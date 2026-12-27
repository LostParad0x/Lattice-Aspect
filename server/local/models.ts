import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, type Hash } from 'node:crypto';
import { coded } from '../lib/http.js';
import { climbsOut } from '../lib/paths.js';
import { writeDurable } from '../orchestration/store.js';
import { readGgufHeader } from './gguf.js';
import type { PauseGate } from '../../shared/pause.js';
import type { PauseSource } from '../pause/control.js';
import type { ProfileView } from '../../shared/local-profiles.js';
import { isRepoName, type CatalogModel } from '../../shared/local-catalog.js';
import {
  downloadActive, fileNameFromUrl, fileNameProblem, normaliseSha256, setActive, setPathProblem, sourceText, urlProblem,
  type DownloadState, type DownloadView, type FileRecord, type HeaderRead, type LibraryFolder, type LibraryModel, type LibraryReport, type ModelUse, type PartialDownload,
  type SetFileInput, type SetFileView, type SetState, type SetView,
} from '../../shared/local-models.js';
import { LOCAL_MODEL_NOT_FETCHED, SET_MAX_FILES, catalogSet, hubFileAddress, isCommit, repoFolderName, type HubListing } from '../../shared/local-hub.js';
import { HUB_BASE, HUB_FILE_HOSTS, HUB_HOSTS_WORDS, hubFiles, hubHeader, hubSearch } from './hub.js';
import type { HubAuth } from './hf-auth.js';
import { hfInspectRepo, type HfInspectResult, type HfRateCoordinator } from './hf-inspect.js';
import { headerFileOf, hubPickOf, taskFrom, type HubHeader, type HubPick, type HubRef, type HubSearch } from '../../shared/local-hub-search.js';
import { windowsNameProblem } from '../../shared/local-engines.js';
import { TransferTimeout, TransferTooLarge, getFollowing, saveBody, type Answer } from './transfer.js';

/**
 * The model manager (upgrade plan 4.3, 2026-11-10; shared/local-models.ts says what it shows, docs/LOCAL-MODELS.md §10).
 *
 * The library: the folders the user named (data/local-models/library.json, none by default), looked through to a depth of
 * four, at most 20,000 entries and a few seconds each, never following a link. Each GGUF file's header is read (at most
 * 64 MiB of it, gguf.ts) for its architecture, parameter count, quantisation and window; a model in several files is one
 * entry with every part's size. Other formats (safetensors) are listed by size only. Each folder has its total size on
 * disk, its models' size and its drive's free space. Which launch profiles name each file comes from the profiles' list.
 * Removing a folder from the library changes only the list: no file is touched.
 *
 * The download: one at a time, only when the owner's page asks (its routes hold the page key, this start's approval token
 * and the app's Origin), never while Agentic OS is paused, and never by itself. From an https:// address (each redirect
 * checked the same way) into a folder of the library, as <name>.part beside a small note of where it came from, so a
 * second start with the same address resumes it with a Range request. Before any byte is written: the server must say the
 * file's size, the drive must have that much free plus a reserve, the name must not exist (nothing is ever overwritten),
 * and a SHA-256 given by the owner must agree with one the server offers (Hugging Face's x-linked-etag, or a Repr-Digest).
 * The checksum is computed as the bytes arrive; a mismatch keeps nothing. With no checksum to compare, the result says so
 * plainly. A cancel, the pause, a cut connection or 60 s without data stop it and keep the part for a later resume.
 *
 * No heavy-job lease (scripts/job-lease.mjs): nothing in the app takes one (shared/leases.ts), launch profiles decided the
 * same for long work, and a download waits on the network, not on the processor; an exclusive lease held for an hour's
 * download would stop every other agent's checks on the PC. It stops while paused instead, at any level: a download
 * resumes where it stopped, so stopping costs nothing, and a drain does not wait on an hour's transfer.
 *
 * Removing a model file is not built: the code base has no way to move a file to the system Recycle Bin, and the model
 * manager deletes nothing the owner put there. It deletes only its own part files: a failed checksum's, and a part the
 * owner discards (one that carries Agentic OS's note).
 *
 * A set (cockpit plan C3, 2026-11-22; shared/local-hub.ts, docs/LOCAL-MODELS.md §16): several files of one Hugging Face
 * repository at a pinned commit (every shard of a quantisation, a vision projector), or a catalog model's files, fetched
 * one after another through the same download (part files, resume, checksum, pause and space rules), each with the SHA-256
 * the Hub's file list or the catalog gives as the checksum it must have, from an address built here from the repository,
 * the commit and the path (never taken from a request). Into <library folder>/<owner>--<name>/, each file keeping its own
 * sub-folder, and nowhere outside that. Before the first byte: the folder is in the library, the drive has room for the
 * whole set plus the reserve, and no file of the set would overwrite one already there (one with the right size is
 * skipped as "already there, not checked", unless checkExisting asks for its SHA-256). One set at a time, never beside a
 * single download. Its plan is kept in <owner>--<name>/.agentic-os-set.json (repository, commit, files, hashes, which were
 * verified; never a sign-in), so Download set with the same choice continues after a stop, a pause or a restart.
 *
 * Engine installs (cockpit plan C4, 2026-11-22; server/local/engines.ts, docs/LOCAL-MODELS.md §17) share the one transfer
 * at a time: an install reserves it for its whole run (reserveTransfer), so no download or set starts while it downloads,
 * unpacks, checks or places a build, and none of it starts while a download or a set runs. Its release files come through
 * this same download (fetchReserved: begin, with the release's SHA-256 as the checksum it must have, into the engines
 * folder's .downloads), so the redirect checks, part files and notes, resume, hashing, space check and pause are these. An
 * engine's file is not shown as the Models download (download() leaves it out), its own Cancel is the install's, and Pause
 * everything lists the install, not the file.
 *
 * Every file's bytes come through node:https (server/local/transfer.ts, 2026-11-22), not fetch: on the owner's 1 Gbps line
 * fetch carried a Hugging Face file at 7.5 MB/s where node:https carried it at 102.6 MB/s. The redirect checks, the time
 * limits, the part file, resume, the checksum and every sentence are this file's, as before; only the speed changed.
 */

const FILE_VERSION = 1, NOTE_VERSION = 1, MAX_FOLDERS = 20;
const MAX_DEPTH = 4, MAX_ENTRIES = 20_000, SCAN_MS = 8_000, CACHE_MS = 15_000;
const DEFAULT_RESERVE = 1024 ** 3, HEADERS_MS = 30_000, IDLE_MS = 60_000, TICK_MS = 250, MAX_REDIRECTS = 5, START_WAIT_MS = 15_000, SAMPLE_MS = 100;
const SKIP_DIRS = new Set(['.git', 'node_modules', '$recycle.bin', 'system volume information']);
const MODEL_FILE = /\.(gguf|safetensors)$/i;
const PART = /^(.*)-(\d{5})-of-(\d{5})\.(gguf|safetensors)$/i;
const GIB = 1024 ** 3;
/** Results opened and kept for Download and Download and set up. */
const MAX_LOOKS = 16;
const gib = (n: number) => `${(n / GIB).toFixed(n >= 100 * GIB ? 0 : 2)} GiB`;
const size = (n: number) => (n >= GIB / 10 ? gib(n) : n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MiB` : `${n.toLocaleString('en-US')} bytes`);

type Fetch = (url: string, init: RequestInit) => Promise<Response>;
export interface DriveSpace { freeBytes: number; totalBytes: number }

/** Terminal set-download completion event (model-card interface B3, 2026-11-26): fired once per set job id in endSet(). */
export interface SetFinishedEvent {
  id: string;
  state: SetState;
  repo: string;
  revision: string;
  detail?: string;
}

export interface ModelLibraryOptions {
  dataDir: string;
  pause?: PauseGate;
  /** The launch profiles as listed now, for "used by" and for refusing changes to a file a running profile holds. */
  profiles?: () => readonly ProfileView[];
  /** For the Hub's file list, search and 1 MiB header read only. A download's bytes never go through fetch (transfer.ts). */
  fetch?: Fetch;
  /** Plain HTTP to 127.0.0.1 / localhost: tests' stand-in servers only. Off in the app. */
  allowLoopbackHttp?: boolean;
  /** A folder's drive: free and total bytes, or null when it cannot be read. */
  drive?: (dir: string) => Promise<DriveSpace | null>;
  /** Free space a download must leave on its drive (1 GiB). */
  reserveBytes?: number;
  headersMs?: number;
  idleMs?: number;
  headerCap?: number;
  now?: () => number;
  /** Tests only: a loopback stand-in's address in place of https://huggingface.co, for the file list and a set's files. */
  hubBase?: string;
  /** Tests only: override allowed redirect hosts for Hugging Face downloads (production uses HUB_FILE_HOSTS). */
  hubHosts?: readonly string[];
  /** Tests only: extra loopback redirect origins fetchHubFile may follow (e.g. a second stand-in storage server). Never set in production. */
  hubTestRedirectOrigins?: readonly string[];
  hubTimeoutMs?: number;
  /** Optional user-supplied Hugging Face token store (Stage 2): sent ONLY to huggingface.co when a repo needs it. */
  hubAuth?: HubAuth;
}

interface StoreFile { version: typeof FILE_VERSION; folders: string[] }
/** The note beside a part: where it came from and what it must be, for a resume. No sign-in is ever in it. set: the
 * repository and commit when the part is a file of a set. */
interface PartNote { version: typeof NOTE_VERSION; url: string; totalBytes: number; etag?: string; lastModified?: string; sha256?: string; sha256Source?: 'you' | 'server' | 'list'; startedAt: string; set?: { repo: string; revision: string } }
/** A set's plan, in its sub-folder as .agentic-os-set.json. revision: the last run's commit. Each file: verified, it was
 * checked against its SHA-256 here, and since 2026-11-23 with the commit whose list gave that hash (revision), the file's
 * modified time once it was in place (mtimeMs) and when (checkedAt). A run keeps the entries of the files it does not
 * name, so a second set into the same folder (another quantisation from a search) never drops the first one's record. */
interface SetNoteFile extends SetFileInput { verified?: true; revision?: string; mtimeMs?: number; checkedAt?: string }
interface SetNote { version: typeof NOTE_VERSION; repo: string; revision: string; from: string; files: SetNoteFile[]; startedAt: string }
const SET_NOTE = '.agentic-os-set.json';

/**
 * The writer's claim on a part file, beside it as <name>.part.lock (2026-11-23): one writer per part across every process.
 * Found on the owner's PC: a downloader whose shell was stopped kept running, a second one was started on the same folder,
 * resumed the same part from the size it read while the first still wrote, and the two together left the whole file
 * followed by a second copy of its last 1,361,931 bytes, which the second recorded as verified (its checksum covered the
 * bytes it meant to write, not what the disk held). The lock names the process and is touched every few seconds while it
 * downloads; one whose process is gone, or untouched for a minute, is stale and taken over.
 */
interface PartLock { version: 1; pid: number; token: string; startedAt: string }
const LOCK_STALE_MS = 60_000, LOCK_TOUCH_MS = 5_000;
const pidAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; } };

/** One file's download as the set or the owner's form asks for it. engine: the install's name, for an engine's release
 * file (cockpit plan C4). */
interface Begin { signIn?: boolean; url: string; folder: string; dir: string; fileName: string; expected: string | null; source: 'you' | 'list' | null; sourceDetail?: string; set?: { repo: string; revision: string }; ownerPage?: boolean; engine?: string; hosts?: readonly string[]; hostsWords?: string; cancelWords?: string; resumeHint?: string }

/** A host is on a reserved file's list: named exactly, or under an entry that starts with a dot (".hf.co" takes
 * cas-bridge.xethub.hf.co; Creative Studio's downloads, 2026-11-23). */
export const hostAllowed = (host: string, hosts: readonly string[]): boolean => {
  const h = host.toLowerCase();
  return hosts.some((x) => (x.startsWith('.') ? h.endsWith(x) || h === x.slice(1) : h === x));
};
const GITHUB_WORDS = 'one of GitHub\'s hosts for release files';

interface SetJob {
  view: SetView;
  notePath: string;
  checkExisting: boolean;
  /** Explicit owner-page opt-in (M1): only page actions may use the saved Hugging Face token until Stage 3's approval gate exists. */
  ownerPage: boolean;
  /** Files already there whose SHA-256 was checked when this set (or an earlier run of it) fetched them. */
  verifiedEarlier: Set<string>;
  controller: AbortController;
  stopReason?: 'cancel' | 'pause' | 'shutdown';
  finished: Promise<void>;
}

interface Job {
  view: DownloadView;
  url: string;
  part: string;
  note: string;
  set?: { repo: string; revision: string };
  /** Explicit owner-page opt-in (M1): only page actions may retry a 401/403 from huggingface.co with the saved token. */
  ownerPage?: boolean;
  /** A reserved file its publisher gives only to a signed-in account (a Creative Studio recipe's, 2026-12-26), fetched by the
   * owner's own press on the page: the saved token is used as for an owner-page set, never for an agent's or the voice's. */
  signIn?: boolean;
  /** An engine install's release file (cockpit plan C4): the install's name. */
  engine?: string;
  /** An engine's file: the only hosts it may be sent on to (GitHub's own for release files). */
  hosts?: readonly string[];
  /** What those hosts are, in words ("one of GitHub's hosts for release files"). */
  hostsWords?: string;
  /** Where the reserved file's own Cancel is, said when the Models Cancel is pressed. */
  cancelWords?: string;
  /** A reserved file that is kept and resumed (ComfyUI's install, 2026-11-23): what the person does to go on. */
  resumeHint?: string;
  controller: AbortController;
  /** This writer's claim on the part (PartLock), and when it was last touched. */
  lock: { file: string; token: string; touchedAt: number };
  stopReason?: 'cancel' | 'pause' | 'shutdown' | 'idle' | 'headers';
  /** [when, bytes written to the part] taken as data arrives, at most every SAMPLE_MS (recentRate). */
  samples: Array<[number, number]>;
  /** The bytes written to the part so far (the part's start plus what saveBody's file stream wrote), while it downloads. */
  written?: () => number;
  lastByteAt: number;
  requestAt?: number;
  finished: Promise<void>;
}

interface Found { path: string; rel: string; size: number; mtimeMs: number }

const keyOf = (p: string) => { const r = path.resolve(p); return process.platform === 'win32' ? r.toLowerCase() : r; };
const absolute = (v: unknown): v is string => typeof v === 'string' && (path.win32.isAbsolute(v) || path.posix.isAbsolute(v)) && v.length <= 400 && !/[\0\r\n]/.test(v);
const isDir = (f: string) => { try { return fs.statSync(f).isDirectory(); } catch { return false; } };
const exists = (f: string) => { try { fs.lstatSync(f); return true; } catch { return false; } };
const inside = (child: string, parent: string) => { const rel = path.relative(parent, child); return !!rel && !climbsOut(rel) && !path.isAbsolute(rel); };

/** The window a download's speed is the average over. */
export const RATE_WINDOW_MS = 5_000;

/**
 * A download's speed (2026-11-23, a real run: the page said 34.8 MB/s while 26.8 arrived, and 12.2 against 7.4): the plain
 * average of the bytes written over the last five seconds up to now. Before this it was taken between the first and the last
 * sample inside the window, so the time before the first and after the last sample (a slow interval with no data, a pause
 * between bursts) was left out and the figure ran high. Here the window ends now, with the bytes written now, and starts at
 * the newest sample at or before five seconds ago (or the first, when the download is younger), so every second counts.
 * Null with less than half a second to go on.
 */
export function recentRate(samples: ReadonlyArray<readonly [number, number]>, now: number, bytesNow: number, windowMs = RATE_WINDOW_MS): number | null {
  if (!samples.length) return null;
  let start = samples[0]!;
  for (const s of samples) { if (s[0] <= now - windowMs) start = s; else break; }
  const ms = now - start[0];
  if (ms < 500) return null;
  return Math.max(0, Math.round(((bytesNow - start[1]) * 1000) / ms));
}

export async function defaultDrive(dir: string): Promise<DriveSpace | null> {
  try { const s = await fs.promises.statfs(dir); return { freeBytes: s.bavail * s.bsize, totalBytes: s.blocks * s.bsize }; } catch { return null; }
}

/** The SHA-256 a response offers for the whole file: Hugging Face's x-linked-etag, a Repr-Digest, or (on a whole-file
 * answer) a Digest. Undefined when none is a SHA-256. */
export function offeredSha256(headers: Headers, whole: boolean): { sha: string; detail: string } | undefined {
  const linked = headers.get('x-linked-etag')?.replace(/^W\//, '').replace(/"/g, '').trim();
  if (linked && /^[a-f0-9]{64}$/i.test(linked)) return { sha: linked.toLowerCase(), detail: "the server's x-linked-etag header" };
  const fromB64 = (b64: string) => { try { const hex = Buffer.from(b64, 'base64').toString('hex'); return hex.length === 64 ? hex : undefined; } catch { return undefined; } };
  const repr = /sha-256=:([A-Za-z0-9+/=]+):/i.exec(headers.get('repr-digest') ?? '');
  if (repr) { const hex = fromB64(repr[1]!); if (hex) return { sha: hex, detail: "the server's Repr-Digest header" }; }
  const digest = /sha-256=([A-Za-z0-9+/=]+)/i.exec(headers.get('digest') ?? '');
  if (whole && digest) { const hex = fromB64(digest[1]!); if (hex) return { sha: hex, detail: "the server's Digest header" }; }
  return undefined;
}

const STATE_WORDS: Record<DownloadState, string | undefined> = { connecting: undefined, downloading: undefined, verifying: undefined, done: 'finished', failed: 'failed', cancelled: 'was cancelled', stopped: 'was stopped, its part kept' };

export class ModelLibrary {
  private folders: string[] = [];
  private problems: string[] = [];
  private job?: Job;
  private set?: SetJob;
  /** cockpit plan C4: an engine install holding the one transfer at a time, with the sentence a refusal says. */
  private reservation?: { token: string; words: string };
  private closing = false;
  private cached?: { at: number; report: Omit<LibraryReport, 'download'> };
  private scanning?: Promise<Omit<LibraryReport, 'download'>>;
  private readonly headers = new Map<string, HeaderRead>();
  /** Find a model on Hugging Face: the starting list per sort, asked once while the service runs, and the results opened. */
  private readonly starting = new Map<string, HubSearch>();
  private readonly looks = new Map<string, { listing: HubListing; header: HubHeader | null }>();
  private readonly fetchImpl: Fetch;
  constructor(private readonly opts: ModelLibraryOptions) {
    this.fetchImpl = opts.fetch ?? ((url, init) => fetch(url, init));
    this.load();
  }

  private now() { return this.opts.now?.() ?? Date.now(); }
  private file() { return path.join(this.opts.dataDir, 'local-models', 'library.json'); }

  // ------------------------------------------------------------------------------------------------ the folder list

  private load(): void {
    if (!fs.existsSync(this.file())) return;
    try {
      const v = JSON.parse(fs.readFileSync(this.file(), 'utf8')) as Partial<StoreFile>;
      if (v?.version !== FILE_VERSION || !Array.isArray(v.folders)) throw new Error('not a library this build knows');
      this.folders = v.folders.filter(absolute).slice(0, MAX_FOLDERS);
    } catch (error) { this.problems.push(`data/local-models/library.json could not be read (${(error as Error).message}); it is left as it is until a folder is added.`); }
  }
  private save(): void { writeDurable(this.file(), JSON.stringify({ version: FILE_VERSION, folders: this.folders } satisfies StoreFile, null, 2)); }

  list(): string[] { return [...this.folders]; }

  /** Add a folder to the library: an absolute path to a folder that exists, not inside or around one already listed. */
  addFolder(raw: unknown): { folders: string[] } {
    if (!absolute(raw)) throw coded('Give the full path of a folder, such as D:\\Models.', 'BAD_REQUEST');
    const dir = path.resolve(raw.trim());
    if (!isDir(dir)) throw coded(`${dir} is not a folder that exists. Create it first (an empty folder is fine: downloads can go there).`, 'BAD_REQUEST');
    if (this.folders.length >= MAX_FOLDERS) throw coded(`The library already has ${MAX_FOLDERS} folders.`, 'CONFLICT');
    for (const f of this.folders) {
      if (keyOf(f) === keyOf(dir)) throw coded(`${dir} is already in the library.`, 'CONFLICT');
      if (inside(keyOf(dir), keyOf(f))) throw coded(`${dir} is inside ${f}, which is already in the library.`, 'CONFLICT');
      if (inside(keyOf(f), keyOf(dir))) throw coded(`${dir} holds ${f}, which is already in the library; remove that one first.`, 'CONFLICT');
    }
    this.folders.push(dir); this.save(); this.cached = undefined;
    return { folders: this.list() };
  }

  /** Take a folder off the list. Its files are not touched. */
  removeFolder(raw: unknown): { folders: string[] } {
    const at = typeof raw === 'string' ? this.folders.findIndex(f => keyOf(f) === keyOf(raw)) : -1;
    if (at < 0) throw coded('That folder is not in the library.', 'NOT_FOUND');
    if (downloadActive(this.job?.view) && keyOf(this.job!.view.folder) === keyOf(this.folders[at]!)) throw coded('A download into that folder is running; cancel it first.', 'CONFLICT');
    if (setActive(this.set?.view) && keyOf(this.set!.view.folder) === keyOf(this.folders[at]!)) throw coded('A set is downloading into that folder; cancel it first.', 'CONFLICT');
    this.folders.splice(at, 1); this.save(); this.cached = undefined;
    return { folders: this.list() };
  }

  private libraryFolder(raw: unknown): string {
    const f = typeof raw === 'string' ? this.folders.find(x => keyOf(x) === keyOf(raw)) : undefined;
    if (!f) throw coded('Downloads go only into a folder of the library; add the folder there first.', 'BAD_REQUEST');
    if (!isDir(f)) throw coded(`${f} does not exist now.`, 'BAD_REQUEST');
    return f;
  }

  // ------------------------------------------------------------------------------------------------ the look

  /** The library as of its last look (kept 15 s), looked at again when fresh. One look at a time. */
  async report(fresh = false): Promise<LibraryReport> {
    const now = this.now();
    if (!fresh && this.cached && now - this.cached.at < CACHE_MS) return { ...this.cached.report, download: this.download(), set: this.setView() };
    if (!this.scanning) this.scanning = this.scan().finally(() => { this.scanning = undefined; });
    const report = await this.scanning;
    return { ...report, download: this.download(), set: this.setView() };
  }

  private async scan(): Promise<Omit<LibraryReport, 'download'>> {
    const started = this.now(), folders: LibraryFolder[] = [], models: LibraryModel[] = [];
    const profiles = (() => { try { return this.opts.profiles?.() ?? []; } catch { return []; } })();
    for (const root of this.folders) {
      const { folder, found } = await this.scanFolder(root);
      folders.push(folder);
      const list = await this.modelsIn(root, found, profiles);
      folder.modelCount = list.length;
      folder.modelBytes = list.reduce((s, m) => s + m.bytes, 0);
      models.push(...list);
    }
    const notes = [...this.problems];
    if (!this.folders.length) notes.push('No folder is in the library yet.');
    const report = { at: new Date(this.now()).toISOString(), tookMs: this.now() - started, folders, models, notes };
    this.cached = { at: this.now(), report };
    return report;
  }

  private async scanFolder(root: string): Promise<{ folder: LibraryFolder; found: Found[] }> {
    const folder: LibraryFolder = { path: root, state: 'ok', modelCount: 0, modelBytes: 0, folderBytes: 0, fileCount: 0, drive: { freeBytes: null, totalBytes: null }, partials: [] };
    const found: Found[] = [];
    const drive = await (this.opts.drive ?? defaultDrive)(root);
    folder.drive = drive ? { freeBytes: drive.freeBytes, totalBytes: drive.totalBytes } : { freeBytes: null, totalBytes: null, note: "Its drive's free space could not be read." };
    if (!isDir(root)) { folder.state = 'missing'; folder.problem = 'It does not exist now (a drive not connected, or the folder moved).'; return { folder, found }; }
    const deadline = this.now() + SCAN_MS, queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
    let entries = 0, links = 0, unread = 0;
    while (queue.length) {
      const { dir, depth } = queue.shift()!;
      let list: fs.Dirent[];
      try { list = await fs.promises.readdir(dir, { withFileTypes: true }); }
      catch (error) {
        if (dir === root) { folder.state = 'unreadable'; folder.problem = `It could not be read (${(error as NodeJS.ErrnoException).code ?? (error as Error).message}).`; return { folder, found }; }
        unread += 1; continue;
      }
      for (const d of list) {
        entries += 1;
        if (entries > MAX_ENTRIES) { folder.partial = `The look stopped after ${MAX_ENTRIES.toLocaleString('en-US')} entries; the figures cover only those.`; queue.length = 0; break; }
        if (this.now() > deadline) { folder.partial = `The look stopped after ${SCAN_MS / 1000} seconds; the figures cover only what it reached.`; queue.length = 0; break; }
        const full = path.join(dir, d.name);
        if (d.isSymbolicLink()) { links += 1; continue; }
        if (d.isDirectory()) { if (depth + 1 < MAX_DEPTH && !SKIP_DIRS.has(d.name.toLowerCase())) queue.push({ dir: full, depth: depth + 1 }); continue; }
        if (!d.isFile()) continue;
        let st: fs.Stats;
        try { st = await fs.promises.stat(full); } catch { continue; }
        folder.folderBytes += st.size; folder.fileCount += 1;
        if (MODEL_FILE.test(d.name)) found.push({ path: full, rel: path.relative(root, full), size: st.size, mtimeMs: st.mtimeMs });
        else if (/\.gguf\.part$/i.test(d.name)) { const p = this.partialAt(full, st.size); if (p) folder.partials.push(p); }
      }
    }
    if (!folder.partial && queue.length === 0 && entries && unread) folder.partial = `${unread} folder${unread === 1 ? '' : 's'} inside could not be read.`;
    if (links) folder.problem = `${links} link${links === 1 ? ' was' : 's were'} not followed.`;
    return { folder, found };
  }

  private partialAt(part: string, bytes: number): PartialDownload | undefined {
    const note = readNote(`${part}.json`);
    if (!note) return undefined;
    return { fileName: path.basename(part).replace(/\.part$/i, ''), path: part, bytes, totalBytes: note.totalBytes || null, url: note.url, startedAt: note.startedAt ?? null, ...(note.set && typeof note.set.repo === 'string' ? { set: note.set.repo } : {}) };
  }

  private async header(f: Found): Promise<HeaderRead> {
    const key = `${keyOf(f.path)}|${f.size}|${f.mtimeMs}`;
    const hit = this.headers.get(key);
    if (hit) return hit;
    const read = await readGgufHeader(f.path, { cap: this.opts.headerCap });
    if (this.headers.size > 2000) this.headers.clear();
    this.headers.set(key, read);
    return read;
  }

  private async modelsIn(root: string, found: Found[], profiles: readonly ProfileView[]): Promise<LibraryModel[]> {
    // a model in several files (name-00001-of-00003.gguf) is one entry: grouped by folder, name and part count
    const groups = new Map<string, { parts: Map<number, Found>; expected: number | null }>();
    for (const f of found) {
      const m = PART.exec(path.basename(f.path));
      const key = m ? `${keyOf(path.dirname(f.path))}|${m[1]!.toLowerCase()}|${m[3]}|${m[4]!.toLowerCase()}` : keyOf(f.path);
      const g = groups.get(key) ?? { parts: new Map<number, Found>(), expected: m ? Number(m[3]) : null };
      g.parts.set(m ? Number(m[2]) : 1, f);
      groups.set(key, g);
    }
    const uses = usesOf(profiles);
    const out: LibraryModel[] = [];
    const notes = new Map<string, { dir: string; note: SetNote } | null>();
    for (const g of groups.values()) {
      const ordered = [...g.parts.entries()].sort((a, b) => a[0] - b[0]).map(([, f]) => f);
      const first = ordered[0]!, gguf = /\.gguf$/i.test(first.path);
      let header: HeaderRead | null = null;
      if (gguf) {
        header = await this.header(first);
        if (header.facts && (g.expected ?? 1) > 1) {
          // each part lists its own tensors: the count is the sum, known only when every part is here and read
          const complete = ordered.length === g.expected;
          let parameters: number | null = complete ? header.facts.parameters : null;
          if (complete) for (const f of ordered.slice(1)) { const h = await this.header(f), more = h.facts?.parameters; parameters = parameters !== null && typeof more === 'number' ? parameters + more : null; }
          header = { ...header, facts: { ...header.facts, parameters, notes: [...header.facts.notes, ...(complete ? [] : [`Only ${ordered.length} of its ${g.expected} files are here, so it cannot be loaded and its parameter count is not known.`])] } };
        }
      }
      const facts = header?.facts;
      const role: LibraryModel['role'] = /mmproj/i.test(path.basename(first.path)) || facts?.kind === 'mmproj' || facts?.architecture === 'clip' ? 'projector' : facts?.kind === 'adapter' ? 'adapter' : 'model';
      const usedBy: ModelUse[] = [];
      for (const f of ordered) for (const u of uses.get(keyOf(f.path)) ?? []) if (!usedBy.some(x => x.profileId === u.profileId)) usedBy.push(u);
      const record = recordOf(root, ordered, notes);
      out.push({
        ...(record ? { record } : {}),
        id: createHash('sha1').update(keyOf(first.path)).digest('hex').slice(0, 12), folder: root, path: first.path, relative: first.rel, fileName: path.basename(first.path),
        format: gguf ? 'gguf' : 'safetensors', role, bytes: ordered.reduce((s, f) => s + f.size, 0), parts: { found: ordered.length, expected: g.expected },
        modifiedAt: new Date(Math.max(...ordered.map(f => f.mtimeMs))).toISOString(), header, usedBy,
      });
    }
    return out.sort((a, b) => a.relative.localeCompare(b.relative));
  }

  // ------------------------------------------------------------------------------------------------ the download

  /** The current or last download, with its rate over the last few seconds. An engine install's file is not a Models
   * download: it is left out here, and the install shows it (fetchedView). */
  download(): DownloadView | null {
    const j = this.job;
    if (!j || j.engine) return null;
    return this.viewOf(j);
  }

  private viewOf(j: Job): DownloadView {
    const now = this.now();
    const written = downloadActive(j.view) ? j.written?.() : undefined;
    const rate = downloadActive(j.view) ? recentRate(j.samples, now, written ?? j.view.receivedBytes) : null;
    return { ...j.view, checksum: { ...j.view.checksum }, ...(written !== undefined ? { writtenBytes: written } : {}), bytesPerSecond: rate };
  }

  /**
   * Start a download. Refused while paused, while another runs, for an address that is not https://, into a folder that is
   * not in the library, onto a name that exists, and (once the server answered, before any byte is written) when the
   * server does not say the size, the drive is short of space, or two checksums disagree. Resolves once the bytes flow (or
   * after 15 s still asking); the rest runs on, and download() follows it.
   */
  async startDownload(raw: unknown): Promise<DownloadView> {
    this.refuseNew('download');
    const v = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
    const badUrl = urlProblem(v.url, this.opts.allowLoopbackHttp);
    if (badUrl) throw coded(badUrl, 'BAD_REQUEST');
    const url = (v.url as string).trim();
    const folder = this.libraryFolder(v.folder);
    const fileName = typeof v.fileName === 'string' && v.fileName.trim() ? v.fileName.trim() : fileNameFromUrl(url) ?? '';
    const badName = fileNameProblem(fileName);
    if (badName) throw coded(badName, 'BAD_REQUEST');
    let expected: string | null = null;
    if (v.sha256 !== undefined && v.sha256 !== null && v.sha256 !== '') { expected = normaliseSha256(v.sha256) ?? null; if (!expected) throw coded('A SHA-256 checksum is 64 hexadecimal digits.', 'BAD_REQUEST'); }
    const parsedUrl = new URL(url);
    const isHub = hostAllowed(parsedUrl.hostname, HUB_FILE_HOSTS) || (!!this.opts.hubBase && parsedUrl.origin === new URL(this.opts.hubBase).origin);
    return this.begin({ url, folder, dir: folder, fileName, expected, source: expected ? 'you' : null, ...(isHub ? { hosts: this.hubHostsFor(this.opts.hubBase ?? HUB_BASE), hostsWords: HUB_HOSTS_WORDS } : {}) });
  }

  /** Refuse anything new while an engine install holds the transfer, while a download or a set runs, while closing, and
   * while paused. */
  private refuseNew(what: 'download' | 'set'): void {
    if (this.reservation) throw coded(`${this.reservation.words} The ${what} was not started.`, 'CONFLICT');
    if (setActive(this.set?.view)) throw coded(`A set from ${this.set!.view.repo} is downloading. Cancel it, or wait for it to finish.`, 'CONFLICT');
    if (downloadActive(this.job?.view)) throw coded(`One download at a time: ${this.job!.view.fileName} is still downloading. Cancel it, or wait for it to finish.`, 'CONFLICT');
    if (this.closing) throw coded('Lattice Aspect is shutting down; nothing new starts.', 'UNAVAILABLE');
    const held = this.opts.pause?.holding();
    if (held) throw coded(`${held} The ${what} was not started.`, 'PAUSED');
  }

  /** One file's download: the owner's form's, or a set's file (into the set's sub-folder, with the list's checksum). */
  private async begin(b: Begin): Promise<DownloadView> {
    const { url, folder, dir, fileName } = b;
    const target = path.join(dir, fileName), part = `${target}.part`, note = `${part}.json`;
    if (path.dirname(target) !== dir) throw coded('The file name may not name a folder.', 'BAD_REQUEST');
    if (exists(target)) throw coded(`${fileName} is already in ${dir}. Lattice Aspect never overwrites a file: choose another name, or remove that one yourself.`, 'CONFLICT');
    // one writer per part, across processes: claimed before the part is looked at, so a resume reads a part nobody else writes
    // (a folder made for the claim alone is taken away again when nothing was written into it)
    const made = fs.mkdirSync(dir, { recursive: true }) ?? undefined;
    let lock: ReturnType<typeof claimPart>;
    try { lock = claimPart(part, fileName); } catch (error) { removeEmptyUpTo(dir, made); throw error; }
    const letGo = () => { releasePart(lock); removeEmptyUpTo(dir, made); };
    let resumeFrom = 0, prior: PartNote | undefined;
    let expected = b.expected, source: PartNote['sha256Source'] | null = expected ? b.source : null;
    try {
      if (exists(part)) {
        const kept = readNote(note);
        if (!kept) throw coded(`A file named ${fileName}.part is in ${dir} that Lattice Aspect did not write; it is left alone. Choose another name.`, 'CONFLICT');
        if (kept.url !== url) throw coded(`A part of ${fileName} from another address (${sourceText(kept.url)}) is kept in ${dir}: download it again from that address to resume it, or Discard it first.`, 'CONFLICT');
        // The first request can end after the note was saved but before the first
        // write. Even an empty part still carries the checksum the owner chose.
        if (kept.sha256 !== undefined) {
          const saved = normaliseSha256(kept.sha256);
          if (!saved || (expected && expected !== saved)) throw coded(`The saved SHA-256 for ${fileName} is invalid or differs from the new one. Discard the part before starting a different download.`, 'CONFLICT');
          if (!expected) {
            expected = saved;
            source = kept.sha256Source === 'you' || kept.sha256Source === 'list' ? kept.sha256Source : 'server';
          }
        }
        resumeFrom = fs.statSync(part).size;
        if (resumeFrom > 0) prior = kept;
      } else if (exists(note)) { try { fs.unlinkSync(note); } catch { /* left: it describes no part */ } }
    } catch (error) { letGo(); throw error; }

    let ready!: () => void, finish!: () => void;
    const readyP = new Promise<void>(r => { ready = r; });
    const job: Job = {
      url, part, note, ...(b.set ? { set: b.set } : {}), ...(b.ownerPage ? { ownerPage: true } : {}), ...(b.signIn ? { signIn: true } : {}), ...(b.engine ? { engine: b.engine } : {}), ...(b.hosts ? { hosts: b.hosts } : {}), ...(b.hostsWords ? { hostsWords: b.hostsWords } : {}), ...(b.cancelWords ? { cancelWords: b.cancelWords } : {}), ...(b.resumeHint ? { resumeHint: b.resumeHint } : {}), controller: new AbortController(), lock: { ...lock, touchedAt: this.now() }, samples: [], lastByteAt: this.now(), finished: new Promise<void>(r => { finish = r; }),
      view: {
        id: randomBytes(4).toString('hex'), state: 'connecting', source: sourceText(url), folder, fileName, target, receivedBytes: resumeFrom, totalBytes: null, resumedFrom: resumeFrom,
        bytesPerSecond: null, startedAt: new Date(this.now()).toISOString(), checksum: { expected, source, ...(expected && b.sourceDetail ? { sourceDetail: b.sourceDetail } : {}), verified: null },
        ...(b.set ? { set: b.set.repo } : {}),
      },
    };
    this.job = job;
    let refusal: unknown;
    const tick = setInterval(() => this.watch(job), TICK_MS);
    void this.run(job, resumeFrom, ready, prior)
      .catch((error) => { refusal = error; this.end(job, 'failed', (error as Error).message); })
      .finally(() => { clearInterval(tick); letGo(); ready(); finish(); this.cached = undefined; });
    await within(readyP, START_WAIT_MS);
    if (refusal && (refusal as { code?: string }).code) throw refusal;
    return this.viewOf(job);
  }

  /** Every quarter second while a download runs: the pause, the server's first answer and the data's flow. */
  private watch(job: Job): void {
    if (!downloadActive(job.view) || job.stopReason) return;
    const now = this.now();
    // the claim on the part is touched while it downloads (and while a kept part is read for its checksum), so another
    // process reads it as held; real time, not the clock tests give, since another process judges it by the file's time
    if (Date.now() - job.lock.touchedAt >= LOCK_TOUCH_MS) { job.lock.touchedAt = Date.now(); touchPart(job.lock); }
    if (this.opts.pause?.holding()) this.stop(job, 'pause');
    else if (job.view.state === 'connecting' && job.requestAt && now - job.requestAt > (this.opts.headersMs ?? HEADERS_MS)) this.stop(job, 'headers');
    else if (job.view.state === 'downloading' && now - job.lastByteAt > (this.opts.idleMs ?? IDLE_MS)) this.stop(job, 'idle');
  }

  private stop(job: Job, why: NonNullable<Job['stopReason']>): void {
    if (job.stopReason) return;
    job.stopReason = why;
    job.controller.abort(new Error(why));
  }

  private end(job: Job, state: DownloadState, detail: string): void {
    if (!downloadActive(job.view)) return;
    Object.assign(job.view, { state, detail, endedAt: new Date(this.now()).toISOString() });
  }

  private kept(job: Job): string {
    const has = exists(job.part) ? fs.statSync(job.part).size : 0;
    if (!has) return 'Nothing was kept.';
    if (job.resumeHint) return `The ${size(has)} downloaded so far is kept. ${job.resumeHint}`;
    if (job.engine) return `The install deletes the ${size(has)} downloaded so far: an engine's file is always downloaded whole.`;
    return job.set ? `The ${size(has)} downloaded so far is kept as ${job.view.fileName}.part: Download set again with the same choice to resume it.` : `The ${size(has)} downloaded so far is kept as ${job.view.fileName}.part: start it again with the same address to resume, or Discard it.`;
  }

  private async run(job: Job, resumeFrom: number, ready: () => void, prior?: PartNote): Promise<void> {
    const { signal } = job.controller;
    const hash = createHash('sha256');
    let from = resumeFrom, answer: Answer | undefined;
    try {
      if (from > 0) {
        job.view.detail = `Reading the ${size(from)} kept from before, to check the file.`;
        from = await hashFile(job.part, hash, signal);
        job.view.receivedBytes = job.view.resumedFrom = from;
      }
      // ask through node:https (transfer.ts), following at most five redirects, each to an address the same rules allow
      let offered: { sha: string; detail: string } | undefined;
      const headers: Record<string, string> = { accept: '*/*', 'accept-encoding': 'identity', 'user-agent': 'AgenticOS-model-manager' };
      if (from > 0) { headers.range = `bytes=${from}-`; const validator = prior?.etag ?? prior?.lastModified; if (validator) headers['if-range'] = validator; }
      job.view.detail = `Asking ${new URL(job.url).host}.`;
      job.requestAt = this.now();
      const askTransfer = (reqHeaders: Record<string, string>) => getFollowing(job.url, {
        headers: reqHeaders, signal, maxRedirects: MAX_REDIRECTS, headersMs: this.opts.headersMs ?? HEADERS_MS, allowLoopbackHttp: !!this.opts.allowLoopbackHttp,
        onAnswer: (a) => { offered = offeredSha256(a.headers, a.status === 200) ?? offered; },
        checkRedirect: (url) => {
          const bad = urlProblem(url, this.opts.allowLoopbackHttp);
          if (bad) throw coded(`The server sent the download on to ${sourceText(url)}, which is refused: ${bad}`, 'BAD_REQUEST');
          // an engine's file only to GitHub's own hosts for release files (review of C4); a model download keeps the rule above
          if (job.hosts && !hostAllowed(new URL(url).hostname, job.hosts)) throw coded(`The server sent the download on to ${sourceText(url)}, which is not ${job.hostsWords ?? GITHUB_WORDS} (${job.hosts.join(', ')}). Nothing was downloaded.`, 'BAD_REQUEST');
        },
      });
      let r = answer = await askTransfer(headers);
      let usedAuth = false;
      const startOrigin = new URL(job.url).origin;
      let fromHubOrigin = !r.crossedOrigin && new URL(r.url).origin === startOrigin;
      // Public models stay unauthenticated. Only when an owner-page Hugging Face set's unauthenticated hop returns
      // 401/403 from the Hugging Face origin itself (never from a storage host after a redirect — L3, and never for
      // agent/voice calls — M1) and the owner has saved a token do we retry ONCE with Authorization bound strictly to
      // the Hub origin (transfer.ts strips Authorization permanently on every cross-origin redirect).
      if (((job.set && job.ownerPage) || job.signIn) && fromHubOrigin && (r.status === 401 || r.status === 403) && this.opts.hubAuth && await this.opts.hubAuth.readyHasToken()) {
        const auth = await this.opts.hubAuth.authorizationFor(startOrigin);
        if (auth) {
          r.discard();
          offered = undefined;
          usedAuth = true;
          job.requestAt = this.now();
          r = answer = await askTransfer({ ...headers, authorization: auth });
          fromHubOrigin = !r.crossedOrigin && new URL(r.url).origin === startOrigin;
        }
      }
      // what the answer says about the size, and whether it resumes
      let total: number | null = null, restarted = false;
      if (from > 0 && r.status === 206) {
        const m = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(r.headers.get('content-range') ?? '');
        if (!m || Number(m[1]) !== from) throw coded(`The server did not resume from byte ${from.toLocaleString('en-US')}. ${this.kept(job)}`, 'UNAVAILABLE');
        total = m[3] === '*' ? null : Number(m[3]);
      } else if (from > 0 && r.status === 416 && prior && prior.totalBytes === from) {
        total = from; // every byte was already here
      } else if (r.status === 200) {
        if (from > 0) { restarted = true; from = 0; }
        const len = r.headers.get('content-length');
        total = len && /^\d+$/.test(len) ? Number(len) : null;
      } else {
        r.discard();
        if ((job.set || job.signIn) && fromHubOrigin && r.status === 401) {
          throw coded(usedAuth
            ? `Hugging Face rejected your saved token (401). Re-enter or remove it under Local models › Models. ${this.kept(job)}`
            : `Hugging Face refused access to this file (401): the repository is gated or private. Accept its terms on Hugging Face and connect a read-only token under Local models › Models. ${this.kept(job)}`, 'PROVIDER_REFUSED');
        }
        if ((job.set || job.signIn) && fromHubOrigin && r.status === 403) {
          throw coded(usedAuth
            ? `Hugging Face refused access to this file (403). Accept the repository's terms on Hugging Face with that account and check that your fine-grained token allows reading gated or private repositories. ${this.kept(job)}`
            : `Hugging Face refused access to this file (403): the repository is gated or private. Accept its terms on Hugging Face and connect a read-only token under Local models › Models. ${this.kept(job)}`, 'PROVIDER_REFUSED');
        }
        throw coded(`The server answered ${r.status}${r.statusText ? ` ${r.statusText}` : ''}. ${this.kept(job)}`, r.status === 404 || r.status === 410 ? 'NOT_FOUND' : 'UNAVAILABLE');
      }
      const refuse = async (message: string, code = 'CONFLICT') => { r.discard(); throw coded(message, code); };
      if (total === null) await refuse(`The server did not say how large the file is, so the free-space check cannot be made. Lattice Aspect does not start a download it cannot check. ${this.kept(job)}`, 'UNSUPPORTED');
      if (prior && !restarted && prior.totalBytes !== total) await refuse(`The file at that address is now ${size(total!)}, not the ${size(prior.totalBytes)} it was when the part was kept: Discard the part and start again.`);
      const expected = job.view.checksum.expected;
      const whose = job.view.checksum.source === 'list' ? `in ${job.view.checksum.sourceDetail ?? 'the list'}` : job.view.checksum.source === 'server' ? 'saved from the earlier response' : 'you gave';
      if (expected && offered && offered.sha !== expected) await refuse(`The SHA-256 ${whose} (${expected.slice(0, 12)}…) differs from the one the server offers (${offered.sha.slice(0, 12)}…, ${offered.detail}). Nothing was downloaded.`);
      if (!expected && offered) job.view.checksum = { expected: offered.sha, source: 'server', sourceDetail: offered.detail, verified: null };
      const drive = await (this.opts.drive ?? defaultDrive)(job.view.folder);
      const needed = total! - from, reserve = this.opts.reserveBytes ?? DEFAULT_RESERVE;
      if (!drive) await refuse(`The free space on ${job.view.folder}'s drive could not be read, so the check cannot be made. Nothing was downloaded.`, 'UNAVAILABLE');
      if (needed + reserve > drive!.freeBytes) await refuse(`Not enough space: it needs ${size(needed)} more, and the drive has ${size(drive!.freeBytes)} free (${size(reserve)} is kept spare). Nothing was downloaded.`);
      const etag = r.headers.get('etag'), lastModified = r.headers.get('last-modified');
      const restartHash = restarted ? createHash('sha256') : hash;
      fs.mkdirSync(path.dirname(job.part), { recursive: true });
      writeNote(job.note, JSON.stringify({
        version: NOTE_VERSION, url: job.url, totalBytes: total!, ...(etag && !etag.startsWith('W/') ? { etag } : {}), ...(lastModified ? { lastModified } : {}),
        ...(job.view.checksum.expected ? { sha256: job.view.checksum.expected, sha256Source: job.view.checksum.source ?? 'server' } : {}), startedAt: prior?.startedAt && !restarted ? prior.startedAt : job.view.startedAt,
        ...(job.set ? { set: job.set } : {}),
      } satisfies PartNote));
      Object.assign(job.view, { state: 'downloading', totalBytes: total, receivedBytes: from, resumedFrom: from, detail: restarted ? 'The server sent the whole file again, so the part kept before was started over.' : undefined });
      job.lastByteAt = this.now(); job.samples = [[this.now(), from]]; job.written = undefined;
      ready();
      await this.receive(job, r, restartHash, from, total!, restarted);
    } catch (error) {
      // an answer not read to its end gives its connection back (a refusal after the headers, a resume that did not line up)
      answer?.discard();
      // transfer.ts's own time limits end it with the same words as the watch's (whichever comes first)
      if (!job.stopReason && error instanceof TransferTimeout) job.stopReason = error.reason;
      const why = job.stopReason;
      if (!why && (error as { code?: string }).code) throw error;
      const words = why === 'cancel' ? `Cancelled. ${this.kept(job)}`
        : why === 'pause' ? `Stopped because Lattice Aspect is paused. ${this.kept(job)} It doesn’t start again until you start it.`
        : why === 'shutdown' ? `Stopped because Lattice Aspect was closing. ${this.kept(job)}`
        : why === 'idle' ? `No data arrived for ${Math.round((this.opts.idleMs ?? IDLE_MS) / 1000)} seconds. ${this.kept(job)}`
        : why === 'headers' ? `The server did not answer within ${Math.round((this.opts.headersMs ?? HEADERS_MS) / 1000)} seconds. ${this.kept(job)}`
        : `The connection broke at ${size(job.view.receivedBytes)}${job.view.totalBytes ? ` of ${size(job.view.totalBytes)}` : ''} (${(error as Error).message}). ${this.kept(job)}`;
      this.end(job, why === 'cancel' ? 'cancelled' : why === 'pause' || why === 'shutdown' ? 'stopped' : 'failed', words);
    }
  }

  /** The body into the part, through node:https and pipeline (transfer.ts saveBody): each chunk hashed and counted as it
   * arrives, the part closed before this settles, and a chunk past the size said never written. */
  private async receive(job: Job, r: Answer, hash: Hash, from: number, total: number, restarted: boolean): Promise<void> {
    let received = from;
    if (received < total) {
      try {
        await saveBody(r, {
          file: job.part, append: from > 0 && !restarted, signal: job.controller.signal, idleMs: this.opts.idleMs ?? IDLE_MS, limit: total - from,
          onOpen: (written) => { job.written = () => from + written(); },
          onData: (chunk) => {
            hash.update(chunk);
            received += chunk.length;
            job.view.receivedBytes = received; job.lastByteAt = this.now();
            // the rate is the plain average of the bytes written over the last five seconds up to now (recentRate): a sample
            // at most every 100 ms keeps those five seconds in hand at any speed (a chunk is 16 to 64 KiB, thousands a second
            // on a fast line), of what the file has been given, never of a chunk still on its way to it
            const last = job.samples[job.samples.length - 1];
            if (!last || job.lastByteAt - last[0] >= SAMPLE_MS) job.samples.push([job.lastByteAt, job.written?.() ?? received]);
            if (job.samples.length > 400) job.samples.splice(0, job.samples.length - 200);
          },
        });
      } catch (error) {
        if (error instanceof TransferTooLarge) {
          removeQuietly(job.part); removeQuietly(job.note);
          throw coded(`The server sent more than the ${size(total)} it said. Nothing was kept.`, 'UNAVAILABLE');
        }
        throw error;
      }
    } else r.discard();
    if (job.stopReason) throw new Error(job.stopReason);
    if (received < total) throw new Error(`it ended early, at ${size(received)} of ${size(total)}`);
    // all here: compare, then put it in place without overwriting anything
    job.view.state = 'verifying';
    const actual = hash.digest('hex'), expected = job.view.checksum.expected;
    job.view.checksum.actual = actual;
    if (expected && expected !== actual) {
      removeQuietly(job.part); removeQuietly(job.note);
      job.view.checksum.verified = false;
      throw coded(`This isn’t the file that was published (expected checksum ${expected}, got ${actual}). The download was deleted, and nothing was kept.`, 'CONFLICT');
    }
    // the checksum covers the bytes this download read and received; the file must be exactly those bytes, so its size on
    // disk is the size it should be (2026-11-23: a second writer had added 1,361,931 bytes after the end of a verified file)
    const onDisk = fs.statSync(job.part).size;
    if (onDisk !== total) {
      removeQuietly(job.part); removeQuietly(job.note);
      job.view.checksum.verified = false;
      throw coded(`The file on disk is ${onDisk.toLocaleString('en-US')} bytes, not the ${total.toLocaleString('en-US')} that arrived and were checked: something else wrote to it while it downloaded. It was deleted; nothing was kept or marked verified.`, 'CONFLICT');
    }
    if (exists(job.view.target)) throw coded(`A file named ${job.view.fileName} appeared in ${job.view.folder} while it downloaded. Nothing was overwritten; the download stays as ${job.view.fileName}.part.`, 'CONFLICT');
    place(job.part, job.view.target);
    removeQuietly(job.note);
    job.view.checksum.verified = expected ? true : null;
    const src = job.view.checksum.source;
    const how = expected ? `Verified: its SHA-256 matches the one ${src === 'you' ? 'you gave' : src === 'list' ? `in ${job.view.checksum.sourceDetail ?? 'the list'}` : `offered by ${job.view.checksum.sourceDetail ?? 'the server'}`}.` : `Not checked: no checksum was given or offered by the server, so only its size was checked. Its SHA-256 is ${actual}. Compare it with the one its publisher gives.`;
    this.end(job, 'done', `${size(total)} saved as ${job.view.target}. ${how}`);
  }

  /** Cancel the download that runs. The part so far is kept for a resume. */
  async cancelDownload(): Promise<DownloadView> {
    const j = this.job;
    if (setActive(this.set?.view)) throw coded(`That file is one of the set from ${this.set!.view.repo}: cancel the set.`, 'CONFLICT');
    if (j?.engine && downloadActive(j.view)) throw coded(j.cancelWords ?? `That file is part of the install of ${j.engine}: cancel the install on the Engines tab.`, 'CONFLICT');
    if (!j || !downloadActive(j.view)) throw coded('No download is running.', 'CONFLICT');
    this.stop(j, 'cancel');
    await within(j.finished, 5_000);
    return this.viewOf(j);
  }

  // ------------------------------------------------------------------------------------------------ engine installs (C4)

  /**
   * Hold the one transfer at a time for an engine install (cockpit plan C4) until releaseTransfer: no download or set
   * starts meanwhile, and they are refused with `words`. Refused while a download or a set runs (saying which), while
   * another install holds it, while closing and while paused. Returns the token the install's own calls carry.
   */
  reserveTransfer(words: string): string {
    if (this.reservation) throw coded(this.reservation.words, 'CONFLICT');
    if (setActive(this.set?.view)) throw coded(`A set from ${this.set!.view.repo} is downloading in Models. One transfer at a time: cancel it, or wait for it to finish.`, 'CONFLICT');
    if (downloadActive(this.job?.view)) throw coded(`${this.job!.view.fileName} is downloading in Models. One transfer at a time: cancel it, or wait for it to finish.`, 'CONFLICT');
    if (this.closing) throw coded('Lattice Aspect is shutting down; nothing new starts.', 'UNAVAILABLE');
    const held = this.opts.pause?.holding();
    if (held) throw coded(`${held} Nothing was started.`, 'PAUSED');
    const token = randomBytes(12).toString('hex');
    this.reservation = { token, words };
    return token;
  }

  /** Give the transfer back (the install ended, however it ended). A token that does not hold it changes nothing. */
  releaseTransfer(token: string): void { if (this.reservation?.token === token) this.reservation = undefined; }

  private reserved(token: string): void { if (!this.reservation || this.reservation.token !== token) throw coded('The transfer is not held for this install.', 'CONFLICT'); }

  /**
   * One release file of an engine install, through the same download as every other (begin): https only, every redirect
   * checked the same way, a part file and its note beside it in `dir` (the engines folder's .downloads), resume, the space
   * check, the pause, and `sha256` (the release's digest) as the checksum the file must have. The install builds the
   * address; nothing here is taken from a request. Resolves once the bytes flow (or after 15 s still asking).
   */
  async fetchReserved(token: string, f: { url: string; dir: string; fileName: string; sha256: string | null; sourceDetail: string; engine: string; hosts: readonly string[]; hostsWords?: string; cancelWords?: string; resume?: { hint: string; unverifiedOk: boolean }; signIn?: boolean }): Promise<DownloadView> {
    this.reserved(token);
    if (setActive(this.set?.view) || downloadActive(this.job?.view)) throw coded('Another download is running.', 'CONFLICT');
    if (this.closing) throw coded('Lattice Aspect is shutting down; nothing new starts.', 'UNAVAILABLE');
    const held = this.opts.pause?.holding();
    if (held) throw coded(`${held} The download was not started.`, 'PAUSED');
    const badUrl = urlProblem(f.url, this.opts.allowLoopbackHttp);
    if (badUrl) throw coded(badUrl, 'BAD_REQUEST');
    const hosts = f.hosts.map(h => h.toLowerCase());
    if (!hosts.length || !hostAllowed(new URL(f.url).hostname, hosts)) throw coded(`${sourceText(f.url)} is not on ${f.hostsWords ?? GITHUB_WORDS}.`, 'BAD_REQUEST');
    // an engine's file is always verified; ComfyUI's (resume, 2026-11-23) is verified when the release gives a SHA-256, and
    // its card says so when it does not
    const expected = f.sha256 === null ? null : normaliseSha256(f.sha256) ?? null;
    if (f.sha256 !== null && !expected) throw coded(`${f.fileName}'s SHA-256 is not 64 hexadecimal digits.`, 'BAD_REQUEST');
    if (!expected && !f.resume?.unverifiedOk) throw coded(`${f.fileName} needs its SHA-256: an engine's file is always verified.`, 'BAD_REQUEST');
    if (!/^[A-Za-z0-9][A-Za-z0-9._+-]{0,199}$/.test(f.fileName) || windowsNameProblem(f.fileName) || !absolute(f.dir)) throw coded('An engine\'s file needs a plain file name Windows can hold and a full folder path.', 'BAD_REQUEST');
    return this.begin({ url: f.url, folder: f.dir, dir: f.dir, fileName: f.fileName, expected, source: expected ? 'list' : null, sourceDetail: f.sourceDetail, engine: f.engine, hosts, ...(f.hostsWords ? { hostsWords: f.hostsWords } : {}), ...(f.cancelWords ? { cancelWords: f.cancelWords } : {}), ...(f.resume ? { resumeHint: f.resume.hint } : {}), ...(f.signIn ? { signIn: true } : {}) });
  }

  /** The install's file being fetched now (or the last), with its rate; null when the last download is not the install's. */
  fetchedView(token: string): DownloadView | null {
    const j = this.job;
    return j?.engine && this.reservation?.token === token ? this.viewOf(j) : null;
  }

  /** Resolves once the install's current file has ended. */
  fetchSettled(token: string): Promise<void> { return this.job?.engine && this.reservation?.token === token ? this.job.finished : Promise.resolve(); }

  /** Stop the install's file: a cancel, the pause or a shutdown, as the download stops for any of them (its part kept). */
  stopReserved(token: string, why: 'cancel' | 'pause' | 'shutdown'): void {
    const j = this.job;
    if (j?.engine && this.reservation?.token === token && downloadActive(j.view)) this.stop(j, why);
  }

  /** Delete a part Agentic OS kept (it carries Agentic OS's note), never any other file. */
  discardPartial(raw: unknown): { discarded: string } {
    const v = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const folder = this.libraryFolder(v.folder);
    const bad = fileNameProblem(v.fileName);
    if (bad) throw coded(bad, 'BAD_REQUEST');
    const part = path.join(folder, `${v.fileName as string}.part`), note = `${part}.json`;
    if (downloadActive(this.job?.view) && keyOf(this.job!.part) === keyOf(part)) throw coded('That download is running; cancel it first.', 'CONFLICT');
    if (!exists(part) || !readNote(note)) throw coded('There is no part of that name that Lattice Aspect kept.', 'NOT_FOUND');
    if (partHolder(`${part}.lock`)) throw coded('Another Lattice Aspect download is writing that part right now; it is left alone.', 'CONFLICT');
    fs.unlinkSync(part); removeQuietly(note); this.cached = undefined;
    return { discarded: v.fileName as string };
  }

  /** The download's side of Pause everything (server/pause): listed while it runs, stopped by the pause's cancel. */
  pauseSource(): PauseSource {
    return {
      name: 'model-download',
      work: () => {
        const s = this.set;
        if (s && setActive(s.view)) {
          const at = s.view.current === null ? '' : ` (file ${s.view.current + 1} of ${s.view.files.length})`;
          return [{ id: s.view.id, kind: 'job', title: `Model set download: ${s.view.repo}${at}`, startedBy: 'You (Local models › Models)', since: s.view.startedAt, phase: 'running', cooperative: true, stopping: !!s.stopReason,
            detail: 'A set of files Lattice Aspect downloads one at a time. It stops while Lattice Aspect is paused, keeping the finished files and the part of the one it was on.', force: { ok: false, why: 'it is a transfer inside Lattice Aspect, not a process; it stops with its own cancel' } }];
        }
        const j = this.job;
        // an engine install's file is listed as the install (server/local/engines.ts pauseSource)
        if (!j || j.engine || !downloadActive(j.view)) return [];
        return [{ id: j.view.id, kind: 'job', title: `Model download: ${j.view.fileName}`, startedBy: 'You (Local models › Models)', since: j.view.startedAt, phase: 'running', cooperative: true, stopping: !!j.stopReason,
          detail: 'A download Lattice Aspect runs. It stops while Lattice Aspect is paused, keeping the part downloaded so far.', force: { ok: false, why: 'it is a transfer inside Lattice Aspect, not a process; it stops with its own cancel' } }];
      },
      cancel: (id) => {
        const s = this.set;
        if (s && s.view.id === id) {
          if (!setActive(s.view)) throw new Error('it is not running any more');
          this.stopSet(s, 'pause');
          return 'set stopped; the files finished and the part of the one it was on are kept';
        }
        const j = this.job;
        if (!j || j.engine || j.view.id !== id || !downloadActive(j.view)) throw new Error('it is not running any more');
        this.stop(j, 'pause');
        return 'download stopped; the part downloaded so far is kept';
      },
      outcome: (id) => (this.set?.view.id === id ? SET_WORDS[this.set.view.state] : this.job?.view.id === id ? STATE_WORDS[this.job.view.state] : undefined),
    };
  }

  /** At quit: stop a download or a set that runs, keeping what it has. */
  async shutdown(): Promise<void> {
    this.closing = true;
    const s = this.set;
    if (s && setActive(s.view)) { this.stopSet(s, 'shutdown'); await within(s.finished, 6_000); }
    const j = this.job;
    if (!j || !downloadActive(j.view)) return;
    this.stop(j, 'shutdown');
    await within(j.finished, 5_000);
  }

  /** Resolves once the current download has ended (tests). */
  settled(): Promise<void> { return this.job?.finished ?? Promise.resolve(); }
  /** Resolves once the current set has ended (tests). */
  settledSet(): Promise<void> { return this.set?.finished ?? Promise.resolve(); }

  // ------------------------------------------------------------------------------------------------ Hugging Face and sets

  /** The same, as it is known now, for a view that cannot wait. */
  hubConnected(): boolean { return this.opts.hubAuth?.hasToken() ?? false; }

  /** Whether a decrypted Hugging Face token is saved in SecretStore (for gated/private repo access). */
  async hubAuthenticated(): Promise<boolean> {
    return (await this.opts.hubAuth?.readyHasToken()) ?? false;
  }

  /** A Hugging Face repository's file list (server/local/hub.ts): tries unauthenticated first so public repositories
   * never send a token; retries ONCE with the saved token only when called from the owner's page (M1), not paused (L9),
   * and Hugging Face refuses with 401/403. Agent and voice callers omit ownerPage and stay unauthenticated. */
  async hubFiles(repo: unknown, revision?: unknown, opts: { ownerPage?: boolean; signal?: AbortSignal; extra?: boolean } = {}): Promise<HubListing> {
    // signal and extra (2026-11-24, "Can it run here?"): the open's one deadline, and the non-GGUF facts of the same answer
    const baseOpts = { hubBase: this.opts.hubBase, fetch: this.fetchImpl, timeoutMs: this.opts.hubTimeoutMs, ...(opts.signal ? { signal: opts.signal } : {}), ...(opts.extra ? { includeExtra: true } : {}) };
    try {
      return await hubFiles(repo, revision, baseOpts);
    } catch (error) {
      if (!opts.ownerPage || this.opts.pause?.holding() || (error as { code?: string })?.code !== 'PROVIDER_REFUSED' || !this.opts.hubAuth || !(await this.opts.hubAuth.readyHasToken())) throw error;
      const auth = await this.opts.hubAuth.authorizationFor(new URL(this.opts.hubBase ?? HUB_BASE).origin);
      if (!auth) throw error;
      const listing = await hubFiles(repo, revision, { ...baseOpts, authorization: auth });
      return listing.gated || listing.private ? listing : { ...listing, private: true };
    }
  }

  /** Find a model on Hugging Face (2026-11-22; docs/LOCAL-MODELS.md §24): one GET of the public model search. The starting
   * list (no term) is asked once for each sort while the service runs and then answered from that copy. Always unauthenticated. */
  async hubSearch(term: unknown, sort: unknown, catalog?: ReadonlyMap<string, string>, task?: unknown): Promise<HubSearch> {
    const empty = term === undefined || term === null || (typeof term === 'string' && !term.trim());
    const key = startKey(sort, task);
    const kept = empty ? this.starting.get(key) : undefined;
    if (kept) return { ...kept, results: kept.results.map(r => ({ ...r, ...(catalog?.get(r.repo.toLowerCase()) ? { catalog: catalog.get(r.repo.toLowerCase())! } : {}) })), cached: true };
    const got = await hubSearch(term, sort, { hubBase: this.opts.hubBase, fetch: this.fetchImpl, timeoutMs: this.opts.hubTimeoutMs, now: () => this.now(), task, ...(catalog ? { catalog } : {}) });
    if (empty) this.starting.set(key, got);
    return got;
  }

  /** The starting list already asked for a sort (and a task filter, 2026-11-24) while the service runs, if any: answered
   * while Lattice Aspect is paused (2026-11-24, L2), with nothing sent. */
  hubSearchKept(sort: unknown, task?: unknown): HubSearch | undefined {
    const kept = this.starting.get(startKey(sort, task));
    return kept ? { ...kept, results: kept.results.map((r) => ({ ...r })), cached: true } : undefined;
  }

  /** Open a result (2026-11-22): its file list at main, and the first megabyte of one model file for the layer facts its
   * quantisations share (headerFileOf). Public repos stay unauthenticated; gated/private repos send the saved token ONLY
   * on owner-page calls (M1), not paused (L9), to the Hub origin (stripped on redirect). Cache entries are partitioned by
   * ownerPage so an owner-authenticated private listing is never handed to an agent or voice caller. */
  async hubOpen(repo: unknown, opts: { ownerPage?: boolean; signal?: AbortSignal; headerSignal?: AbortSignal } = {}): Promise<{ listing: HubListing; header: HubHeader | null }> {
    const ownerPage = opts.ownerPage === true;
    const listing = await this.hubFiles(repo, undefined, { ownerPage, extra: true, ...(opts.signal ? { signal: opts.signal } : {}) });
    const authenticated = ownerPage && !this.opts.pause?.holding() && (await this.hubAuthenticated());
    const file = headerFileOf(listing, { authenticated });
    let authorization: string | undefined;
    if (file && (listing.gated || listing.private) && authenticated && this.opts.hubAuth) {
      authorization = await this.opts.hubAuth.authorizationFor(new URL(this.opts.hubBase ?? HUB_BASE).origin);
    }
    const header = file ? await hubHeader(listing.repo, listing.sha, file, {
      hubBase: this.opts.hubBase, fetch: this.fetchImpl, timeoutMs: this.opts.hubTimeoutMs,
      ...(this.opts.hubTestRedirectOrigins ? { testRedirectOrigins: this.opts.hubTestRedirectOrigins } : {}),
      ...(authorization ? { authorization } : {}),
      // the header's own signal (2026-11-24): it ends before the open's deadline, so a slow first megabyte still leaves the
      // file list to show, with a note
      ...(opts.headerSignal ?? opts.signal ? { signal: opts.headerSignal ?? opts.signal } : {}),
    }) : null;
    const held = { listing, header };
    const cacheKey = `${listing.repo.toLowerCase()}@${listing.sha}|${ownerPage ? 'owner' : 'anon'}`;
    this.looks.delete(cacheKey);
    this.looks.set(cacheKey, held);
    while (this.looks.size > MAX_LOOKS) this.looks.delete(this.looks.keys().next().value!);
    return held;
  }

  /** "Can it run here?" (2026-11-24, docs/LOCAL-MODELS.md §29): the inspection of a result just opened, from the file list and
   * first megabyte hubOpen read (never read again), plus only the tiny pinned JSON files the repository has (config.json and
   * the like), through this library's own Hugging Face address. No sign-in is ever sent: those reads skip a gated repository. */
  hubInspect(held: { listing: HubListing; header: HubHeader | null }, opts: { signal?: AbortSignal; rateCoordinator?: HfRateCoordinator; noFurtherReads?: boolean } = {}): Promise<HfInspectResult> {
    return hfInspectRepo(held.listing.repo, { prefetched: held, hubBase: this.opts.hubBase, fetch: this.fetchImpl, timeoutMs: this.opts.hubTimeoutMs, ...(opts.signal ? { signal: opts.signal } : {}), ...(opts.rateCoordinator ? { rateCoordinator: opts.rateCoordinator } : {}), ...(opts.noFurtherReads ? { noFurtherReads: true } : {}) });
  }

  /** A choice of a result opened, ready to fetch (shared/local-hub-search.ts hubPickOf). A result not held (the service
   * restarted since) is opened again; one whose commit moved since the page opened it is refused. */
  async hubPick(ref: HubRef, opts: { ownerPage?: boolean } = {}): Promise<HubPick> {
    const ownerPage = opts.ownerPage === true;
    const cacheKey = `${ref.repo.toLowerCase()}@${ref.revision}|${ownerPage ? 'owner' : 'anon'}`;
    const held = this.looks.get(cacheKey) ?? (await this.hubOpen(ref.repo, { ownerPage }));
    if (held.listing.sha !== ref.revision) throw coded(`${ref.repo} has changed on Hugging Face since it was opened. Open it again to see its files as they are now.`, 'CONFLICT');
    const authenticated = ownerPage && !this.opts.pause?.holding() && (await this.hubAuthenticated());
    const pick = hubPickOf(held.listing, held.header, ref.choice, { authenticated });
    if ('problem' in pick) throw coded(pick.problem, 'BAD_REQUEST');
    return pick;
  }

  /** The current or last set, with the bytes of its current file so far. */
  setView(): SetView | null {
    const s = this.set;
    if (!s) return null;
    const v = s.view, j = this.job;
    const finished = v.files.reduce((n, f) => n + (f.state === 'done' || f.state === 'present' ? f.bytes : 0), 0);
    const current = setActive(v) && v.current !== null && j?.set && downloadActive(j.view) && v.files[v.current]?.state === 'downloading' ? j.view.receivedBytes : 0;
    return { ...v, files: v.files.map(f => ({ ...f })), doneBytes: finished + current };
  }

  /**
   * Fetch a set from Hugging Face: { repo, revision (the pinned 40-hex commit), files: [{ path, bytes, sha256 }], folder,
   * checkExisting? }. Each file's address is built here from the repository, the commit and the path. Refused while paused,
   * beside another download or set, and (before the first byte) for a folder not in the library, a path that would leave
   * the set's sub-folder, a file that would overwrite one already there, or a drive without room for the whole set.
   */
  async startSet(raw: unknown, opts: { ownerPage?: boolean } = {}): Promise<SetView> {
    this.refuseNew('set');
    const v = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
    if (!isRepoName(v.repo)) throw coded('Give the repository as owner/name.', 'BAD_REQUEST');
    if (!isCommit(v.revision)) throw coded('A set is fetched at its pinned commit: give the revision as the 40 hexadecimal digits Look answered.', 'BAD_REQUEST');
    if (!Array.isArray(v.files) || !v.files.length || v.files.length > SET_MAX_FILES) throw coded(`A set has 1 to ${SET_MAX_FILES} files.`, 'BAD_REQUEST');
    const files: SetFileInput[] = [], seen = new Set<string>();
    for (const f of v.files as unknown[]) {
      const x = (f && typeof f === 'object' ? f : {}) as Record<string, unknown>;
      const bad = setPathProblem(x.path);
      if (bad) throw coded(bad, 'BAD_REQUEST');
      if (typeof x.bytes !== 'number' || !Number.isSafeInteger(x.bytes) || x.bytes <= 0) throw coded(`${x.path as string} needs its size in bytes.`, 'BAD_REQUEST');
      const sha = normaliseSha256(x.sha256);
      if (!sha) throw coded(`${x.path as string} needs its SHA-256 (64 hexadecimal digits): a set is always verified.`, 'BAD_REQUEST');
      const key = (x.path as string).toLowerCase();
      if (seen.has(key)) throw coded(`${x.path as string} is named twice.`, 'BAD_REQUEST');
      seen.add(key);
      files.push({ path: x.path as string, bytes: x.bytes, sha256: sha });
    }
    return this.beginSet({ repo: v.repo, revision: v.revision, folder: this.libraryFolder(v.folder), files, checkExisting: v.checkExisting === true, from: "Hugging Face's file list", ownerPage: opts.ownerPage === true });
  }

  /** Fetch a catalog model's set: the files of the roles asked (model, shard and mtp-head by default; projector and draft
   * when asked), with the sizes, hashes, repository and revision the catalog gives. A file without a SHA-256 in the catalog
   * makes the model not fetchable. The route finds the entry by its id in the catalog as it is read now. */
  async startSetFromCatalog(model: CatalogModel | undefined, folder: unknown, roles?: unknown, opts: { ownerPage?: boolean } = {}): Promise<SetView> {
    this.refuseNew('set');
    if (!model) throw coded('There is no model with that id in the catalog.', 'NOT_FOUND');
    if (roles !== undefined && (!Array.isArray(roles) || roles.some(r => typeof r !== 'string'))) throw coded('Send roles as a list of words, such as ["model", "shard", "projector"].', 'BAD_REQUEST');
    const ownerPage = opts.ownerPage === true;
    const picked = catalogSet(model, roles as string[] | undefined, { authenticated: ownerPage && (await this.hubAuthenticated()) });
    // catalogSet refuses a model kept on this PC (cockpit plan C6); this says so to the type checker too
    if (picked.problem || model.source.kind !== 'huggingface') throw coded(picked.problem ?? LOCAL_MODEL_NOT_FETCHED, 'BAD_REQUEST');
    return this.beginSet({ repo: model.source.repo, revision: model.source.revision, folder: this.libraryFolder(folder), files: picked.files, checkExisting: false, from: 'the catalog', ownerPage });
  }

  private async beginSet(p: { repo: string; revision: string; folder: string; files: SetFileInput[]; checkExisting: boolean; from: string; ownerPage: boolean }): Promise<SetView> {
    const dir = path.join(p.folder, repoFolderName(p.repo)), notePath = path.join(dir, SET_NOTE), base = this.opts.hubBase ?? HUB_BASE;
    const prior = readSetNote(notePath);
    // a file counts as verified earlier only while the record still holds for it as it is now (its size, and its time when
    // the record kept one): a record never vouches for bytes that are not the ones it checked
    const earlier = new Set<string>();
    if (prior && prior.repo === p.repo) for (const f of prior.files) if (f.verified && entryHolds(dir, f).holds) earlier.add(`${f.path}|${f.sha256}|${f.bytes}`);
    const views: SetFileView[] = [];
    let keptBytes = 0;
    for (const f of p.files) {
      const target = path.join(dir, ...f.path.split('/'));
      if (!inside(target, dir)) throw coded(`${f.path} would leave the set's folder ${dir}; it is refused.`, 'BAD_REQUEST');
      const part = `${target}.part`, url = hubFileAddress(base, p.repo, p.revision, f.path);
      let st: fs.Stats | undefined;
      try { st = fs.lstatSync(target); } catch { st = undefined; }
      if (st) {
        if (!st.isFile()) throw coded(`${f.path} is already in ${dir} and is not a file. Lattice Aspect never overwrites anything: move it away, or choose another library folder.`, 'CONFLICT');
        if (st.size !== f.bytes) throw coded(`${f.path} is already in ${dir} at another size (${size(st.size)}, not ${size(f.bytes)}). Lattice Aspect never overwrites a file: move it away, or choose another library folder.`, 'CONFLICT');
        const verified = earlier.has(`${f.path}|${f.sha256}|${f.bytes}`);
        views.push({ ...f, state: verified ? 'done' : 'present', detail: verified ? 'Already there, verified when this set fetched it.' : p.checkExisting ? 'Already here. It’s checked when its turn comes.' : 'Already there, not checked.' });
        continue;
      }
      // another download (another Lattice Aspect process on the same folder) writing this file now: refused before the set's
      // record is touched (each file's own claim is taken again when its turn comes, in begin)
      const holder = partHolder(`${part}.lock`);
      if (holder) throw coded(`${f.path} is being downloaded into ${path.dirname(part)} by another Lattice Aspect download${holder.pid === process.pid ? '' : ` (process ${holder.pid})`} right now. Two downloads of the same file would mix up its contents, so the set wasn’t started. Wait for that one to finish, or stop it.`, 'CONFLICT');
      if (exists(part)) {
        const kept = readNote(`${part}.json`);
        if (!kept) throw coded(`A file named ${path.basename(part)} is in ${path.dirname(part)} that Lattice Aspect did not write; it is left alone, so the set cannot start.`, 'CONFLICT');
        if (kept.url !== url) throw coded(`A part of ${f.path} from another address (${sourceText(kept.url)}) is kept in ${path.dirname(part)}, so the set cannot start: move it away first.`, 'CONFLICT');
        keptBytes += Math.min(fs.statSync(part).size, f.bytes);
      }
      views.push({ ...f, state: 'waiting' });
    }
    const totalBytes = p.files.reduce((n, f) => n + f.bytes, 0);
    const needed = views.filter(f => f.state === 'waiting').reduce((n, f) => n + f.bytes, 0) - keptBytes, reserve = this.opts.reserveBytes ?? DEFAULT_RESERVE;
    if (needed > 0) {
      const drive = await (this.opts.drive ?? defaultDrive)(p.folder);
      if (!drive) throw coded(`The free space on ${p.folder}'s drive could not be read, so the check cannot be made. Nothing was downloaded.`, 'UNAVAILABLE');
      if (needed + reserve > drive.freeBytes) throw coded(`Not enough space for the set: it needs ${size(needed)} more, and the drive has ${size(drive.freeBytes)} free (${size(reserve)} is kept spare). Nothing was downloaded.`, 'CONFLICT');
    }
    // the last word before anything is written: still nothing else running (the space check awaited)
    this.refuseNew('set');
    fs.mkdirSync(dir, { recursive: true });
    const startedAt = new Date(this.now()).toISOString();
    writeNote(notePath, JSON.stringify(mergedNote(prior, p, earlier, startedAt), null, 2));
    let finish!: () => void;
    const job: SetJob = {
      notePath, checkExisting: p.checkExisting, ownerPage: p.ownerPage, verifiedEarlier: earlier, controller: new AbortController(), finished: new Promise<void>(r => { finish = r; }),
      view: { id: randomBytes(4).toString('hex'), state: 'running', repo: p.repo, revision: p.revision, from: p.from, folder: p.folder, dir, files: views, current: null, totalBytes, doneBytes: 0, startedAt },
    };
    this.set = job;
    void this.runSet(job, base)
      .catch((error) => this.endSet(job, 'failed', (error as Error).message))
      .finally(() => { finish(); this.cached = undefined; });
    return this.setView()!;
  }

  private stopSet(s: SetJob, why: NonNullable<SetJob['stopReason']>): void {
    if (s.stopReason) return;
    s.stopReason = why;
    s.controller.abort(new Error(why));
    const j = this.job;
    if (j?.set && downloadActive(j.view)) this.stop(j, why);
  }

  private readonly setFinishedListeners = new Set<(e: SetFinishedEvent) => void>();

  /** Subscribe to terminal set-download completion (done, failed, cancelled, stopped). Returns an unsubscribe function. */
  onSetFinished(fn: (e: SetFinishedEvent) => void): () => void {
    this.setFinishedListeners.add(fn);
    return () => { this.setFinishedListeners.delete(fn); };
  }

  private endSet(s: SetJob, state: SetState, detail: string): void {
    if (!setActive(s.view) || state === 'running') return;
    Object.assign(s.view, { state, detail, current: null, endedAt: new Date(this.now()).toISOString() });
    if (!this.setFinishedListeners.size) return;
    const event: SetFinishedEvent = { id: s.view.id, state, repo: s.view.repo, revision: s.view.revision, ...(detail ? { detail } : {}) };
    for (const fn of [...this.setFinishedListeners]) {
      try { fn(event); } catch { /* listener errors never break set completion */ }
    }
  }

  /** Mark a file verified in the set's note, so a later run counts it as checked: with the commit whose list gave the hash
   * it was checked against, and the file's time once in place, so the record can later tell whether it still describes the
   * file. Only when the file in place is the size that was checked. */
  private markVerified(s: SetJob, f: SetFileInput): void {
    const note = readSetNote(s.notePath);
    if (!note) return;
    let st: fs.Stats;
    try { st = fs.statSync(path.join(s.view.dir, ...f.path.split('/'))); } catch { return; }
    if (st.size !== f.bytes) return;
    for (const x of note.files) if (x.path === f.path && x.sha256 === f.sha256) Object.assign(x, { verified: true as const, revision: s.view.revision, mtimeMs: st.mtimeMs, checkedAt: new Date(this.now()).toISOString() });
    try { writeNote(s.notePath, JSON.stringify(note, null, 2)); } catch { /* the record only; the file itself is in place */ }
  }

  /** Allowed hosts for a Hugging Face set download: HUB_FILE_HOSTS in production, plus the stand-in host in tests. */
  private hubHostsFor(base: string): readonly string[] {
    if (this.opts.hubHosts) return this.opts.hubHosts;
    if (this.opts.hubBase) return [new URL(base).hostname, ...HUB_FILE_HOSTS];
    return HUB_FILE_HOSTS;
  }

  private async runSet(s: SetJob, base: string): Promise<void> {
    const v = s.view, n = v.files.length;
    const stopWords = (i: number) => {
      const f = v.files[i], done = v.files.filter(x => x.state === 'done' || x.state === 'present').length;
      const at = f ? ` at file ${i + 1} of ${n} (${f.path})` : '';
      const kept = `${done} ${done === 1 ? 'file is' : 'files are'} in place${f && exists(`${path.join(v.dir, ...f.path.split('/'))}.part`) ? ', and the part of the file it was on is kept' : ''}.`;
      return s.stopReason === 'cancel' ? `Cancelled${at}. ${kept} Download set again with the same choice to continue.`
        : s.stopReason === 'pause' ? `Stopped because Lattice Aspect is paused${at}. ${kept} It doesn’t start again on its own. Click Download set with the same choice to carry on.`
        : `Stopped because Lattice Aspect was closing${at}. ${kept} Download set with the same choice continues.`;
    };
    for (let i = 0; i < n; i++) {
      if (!s.stopReason && this.opts.pause?.holding()) s.stopReason = 'pause';
      if (!s.stopReason && this.closing) s.stopReason = 'shutdown';
      if (s.stopReason) { this.endSet(s, s.stopReason === 'cancel' ? 'cancelled' : 'stopped', stopWords(i)); return; }
      const f = v.files[i]!;
      v.current = i;
      const target = path.join(v.dir, ...f.path.split('/'));
      if (f.state === 'done') continue;
      if (f.state === 'present') {
        if (!s.checkExisting) continue;
        f.state = 'checking';
        let actual: string;
        try { const h = createHash('sha256'); await hashFile(target, h, s.controller.signal); actual = h.digest('hex'); }
        catch (error) {
          if (s.stopReason) { f.state = 'present'; this.endSet(s, s.stopReason === 'cancel' ? 'cancelled' : 'stopped', stopWords(i)); return; }
          f.state = 'failed'; f.detail = `It could not be read (${(error as Error).message}).`;
          this.endSet(s, 'failed', `File ${i + 1} of ${n}, ${f.path}, is already here but couldn’t be read to check it. Nothing was changed.`);
          return;
        }
        if (actual !== f.sha256) {
          f.state = 'failed'; f.detail = `Its SHA-256 is ${actual}, not ${f.sha256}.`;
          this.endSet(s, 'failed', `File ${i + 1} of ${n}, ${f.path}, is already there with the right size but another SHA-256 (${actual.slice(0, 12)}…, not ${f.sha256.slice(0, 12)}…). Lattice Aspect never overwrites a file. Move it somewhere else and click Download set again.`);
          return;
        }
        f.state = 'done'; f.detail = 'Already there; its SHA-256 matches.';
        this.markVerified(s, f);
        continue;
      }
      f.state = 'downloading';
      const url = hubFileAddress(base, v.repo, v.revision, f.path);
      const hosts = this.hubHostsFor(base);
      try { await this.begin({ url, folder: v.folder, dir: path.dirname(target), fileName: path.basename(target), expected: f.sha256, source: 'list', sourceDetail: v.from, set: { repo: v.repo, revision: v.revision }, ownerPage: s.ownerPage, hosts, hostsWords: HUB_HOSTS_WORDS }); }
      catch (error) {
        if (s.stopReason) { f.state = 'stopped'; this.endSet(s, s.stopReason === 'cancel' ? 'cancelled' : 'stopped', stopWords(i)); return; }
        f.state = 'failed'; f.detail = (error as Error).message;
        this.endSet(s, 'failed', `File ${i + 1} of ${n}, ${f.path}, failed: ${(error as Error).message}`);
        return;
      }
      const j = this.job!;
      await j.finished;
      const d = j.view;
      if (d.state === 'done') { f.state = 'done'; f.detail = 'Saved and verified.'; this.markVerified(s, f); continue; }
      if (s.stopReason || d.state === 'cancelled' || d.state === 'stopped') {
        s.stopReason ??= d.state === 'cancelled' ? 'cancel' : 'pause';
        f.state = 'stopped'; f.detail = d.detail;
        this.endSet(s, s.stopReason === 'cancel' ? 'cancelled' : 'stopped', stopWords(i));
        return;
      }
      f.state = 'failed'; f.detail = d.detail;
      this.endSet(s, 'failed', `File ${i + 1} of ${n}, ${f.path}, failed: ${d.detail ?? 'it did not finish.'}`);
      return;
    }
    const fetched = v.files.filter(f => f.detail === 'Saved and verified.').length;
    const checked = v.files.filter(f => f.state === 'done' && f.detail !== 'Saved and verified.').length;
    const unchecked = v.files.filter(f => f.state === 'present').length;
    const parts = [fetched ? `${fetched} ${fetched === 1 ? 'file' : 'files'} saved and verified` : '', checked ? `${checked} already there and verified` : '', unchecked ? `${unchecked} already there, not checked` : ''].filter(Boolean);
    this.endSet(s, 'done', `${parts.join('; ')}. In ${v.dir}.`);
  }

  /** Cancel the set that runs: the file it is on stops (its part kept), and the set ends. */
  async cancelSet(): Promise<SetView> {
    const s = this.set;
    if (!s || !setActive(s.view)) throw coded('No set is downloading.', 'CONFLICT');
    this.stopSet(s, 'cancel');
    await within(s.finished, 6_000);
    return this.setView()!;
  }
}

const SET_WORDS: Record<SetState, string | undefined> = { running: undefined, done: 'finished', failed: 'failed', cancelled: 'was cancelled', stopped: 'was stopped, its finished files and part kept' };

/** The starting list's key: its sort and the task filter by its name (2026-11-24), so each filter keeps its own list. */
function startKey(sort: unknown, task: unknown): string {
  return `${sort === 'updated' ? 'updated' : 'downloads'}|${taskFrom(task)}`;
}

function readSetNote(file: string): SetNote | undefined {
  try {
    if (fs.statSync(file).size > 262_144) return undefined;
    const v = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<SetNote>;
    return v?.version === NOTE_VERSION && typeof v.repo === 'string' && typeof v.revision === 'string' && Array.isArray(v.files) ? (v as SetNote) : undefined;
  } catch { return undefined; }
}

/** Whether a set's record of one file still holds for the file in `dir` as it is now: the size it records, and its modified
 * time when it kept one (records from before 2026-11-23 kept none). why: what differs, in words. */
function entryHolds(dir: string, f: SetNoteFile, st?: { size: number; mtimeMs: number }): { holds: boolean; why?: string } {
  let now = st;
  if (!now) { try { now = fs.statSync(path.join(dir, ...f.path.split('/'))); } catch { return { holds: false, why: 'it is not there now' }; } }
  if (now.size !== f.bytes) return { holds: false, why: `it is ${now.size.toLocaleString('en-US')} bytes now (${now.size > f.bytes ? `${(now.size - f.bytes).toLocaleString('en-US')} more` : `${(f.bytes - now.size).toLocaleString('en-US')} fewer`})` };
  if (typeof f.mtimeMs === 'number' && Math.abs(now.mtimeMs - f.mtimeMs) >= 1) return { holds: false, why: 'it has been written to since (its modified time is not the one recorded)' };
  return { holds: true };
}

/** The set's note for a run: this run's files, each keeping its earlier record while that holds (a verified entry is never
 * replaced by an unchecked claim about the same file: one verified as another revision's file stays as it was), and the
 * entries of files this run does not name. A note of another repository is replaced. */
function mergedNote(prior: SetNote | undefined, p: { repo: string; revision: string; from: string; files: SetFileInput[] }, earlier: ReadonlySet<string>, startedAt: string): SetNote {
  const same = prior && prior.repo === p.repo ? prior : undefined;
  const old = new Map((same?.files ?? []).map(f => [f.path, f]));
  const files: SetNoteFile[] = p.files.map((f) => {
    const was = old.get(f.path);
    if (!was || !earlier.has(`${was.path}|${was.sha256}|${was.bytes}`)) return { ...f };
    const kept = { ...was, verified: true as const, revision: was.revision ?? same!.revision };
    return was.sha256 === f.sha256 && was.bytes === f.bytes ? { ...f, ...kept } : kept;
  });
  for (const was of same?.files ?? []) if (!p.files.some(f => f.path === was.path)) files.push(was.verified && !was.revision ? { ...was, revision: same!.revision } : was);
  return { version: NOTE_VERSION, repo: p.repo, revision: p.revision, from: p.from, files, startedAt };
}

/** What the set's record beside a library file says of it (shared/local-models.ts FileRecord): the nearest
 * .agentic-os-set.json from the file's folder up to the library folder, its entry for each part, and whether each still
 * holds. undefined when no record names the file. */
function recordOf(root: string, parts: readonly Found[], notes: Map<string, { dir: string; note: SetNote } | null>): FileRecord | undefined {
  const find = (start: string) => {
    for (let d = start, i = 0; i < MAX_DEPTH + 1; i++, d = path.dirname(d)) {
      const k = keyOf(d);
      if (!notes.has(k)) { const note = exists(path.join(d, SET_NOTE)) ? readSetNote(path.join(d, SET_NOTE)) : undefined; notes.set(k, note ? { dir: d, note } : null); }
      const hit = notes.get(k);
      if (hit) return hit;
      if (k === keyOf(root) || path.dirname(d) === d) return undefined;
    }
    return undefined;
  };
  const at = find(path.dirname(parts[0]!.path));
  if (!at) return undefined;
  const same = (a: string, b: string) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
  const entries = parts.map(f => at.note.files.find(x => same(x.path, path.relative(at.dir, f.path).split(path.sep).join('/'))));
  if (!entries[0] || entries.some(e => !e)) return undefined;
  const checks = parts.map((f, i) => entryHolds(at.dir, entries[i]!, { size: f.size, mtimeMs: f.mtimeMs }));
  const first = entries[0], why = checks.find(c => !c.holds)?.why;
  const holds = checks.every(c => c.holds);
  return { repo: at.note.repo, revision: first.revision ?? at.note.revision, sha256: first.sha256, bytes: entries.reduce((n, e) => n + e!.bytes, 0), verified: entries.every(e => e!.verified === true), holds, ...(why ? { why } : {}), dated: holds && entries.every(e => typeof e!.mtimeMs === 'number') };
}

/** Wait for a promise, at most ms, leaving no timer behind. */
async function within(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([p, new Promise<void>(r => { timer = setTimeout(r, ms); })]);
  clearTimeout(timer);
}

function readNote(file: string): PartNote | undefined {
  try {
    if (fs.statSync(file).size > 16_384) return undefined;
    const v = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<PartNote>;
    return v?.version === NOTE_VERSION && typeof v.url === 'string' && typeof v.totalBytes === 'number' ? (v as PartNote) : undefined;
  } catch { return undefined; }
}

function removeQuietly(file: string): void { try { fs.unlinkSync(file); } catch { /* not there */ } }

/** Who holds a part's claim now, or undefined when nobody does (no claim, or a stale one: its process gone, or untouched
 * for a minute, which also covers a process number the system has since given to another program). */
function partHolder(file: string): PartLock | undefined {
  let st: fs.Stats, v: Partial<PartLock>;
  try { st = fs.statSync(file); if (st.size > 4096) return undefined; v = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<PartLock>; } catch { return undefined; }
  if (Date.now() - st.mtimeMs > LOCK_STALE_MS) return undefined;
  if (v?.version !== 1 || typeof v.pid !== 'number' || typeof v.token !== 'string') return undefined;
  return pidAlive(v.pid) ? (v as PartLock) : undefined;
}

/** Claim a part for this writer (PartLock): created only when no claim is there, so of two writers one wins; a stale claim
 * is taken over. Refused while another writer holds it. */
function claimPart(part: string, fileName: string): { file: string; token: string } {
  const file = `${part}.lock`, token = randomBytes(8).toString('hex');
  const text = JSON.stringify({ version: 1, pid: process.pid, token, startedAt: new Date().toISOString() } satisfies PartLock);
  for (let attempt = 0; attempt < 2; attempt++) {
    try { fs.writeFileSync(file, text, { flag: 'wx' }); return { file, token }; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const held = partHolder(file);
      if (held) throw coded(`${fileName} is being downloaded into this folder by another Lattice Aspect download${held.pid === process.pid ? '' : ` (process ${held.pid})`} right now. Two downloads of the same file would mix up its contents, so this one wasn’t started. Wait for that one to finish, or stop it.`, 'CONFLICT');
      removeQuietly(file);
    }
  }
  throw coded(`${fileName} could not be claimed for this download: another download keeps taking it. Nothing was started.`, 'CONFLICT');
}

/** Show the claim is still held (its file's time). */
function touchPart(lock: { file: string; token: string }): void {
  try { const now = new Date(); fs.utimesSync(lock.file, now, now); } catch { /* gone: the next claim finds none */ }
}

/** Give the claim back, only when it is still this writer's. */
function releasePart(lock: { file: string; token: string }): void {
  try { const v = JSON.parse(fs.readFileSync(lock.file, 'utf8')) as Partial<PartLock>; if (v?.token === lock.token) fs.unlinkSync(lock.file); } catch { /* not there */ }
}

/** Take away the folders a download made, from `dir` up to `made` (the first it created), while they are empty. */
function removeEmptyUpTo(dir: string, made: string | undefined): void {
  if (!made) return;
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    try { if (fs.readdirSync(d).length) return; fs.rmdirSync(d); } catch { return; }
    if (keyOf(d) === keyOf(made) || path.dirname(d) === d) return;
  }
}

/** The note beside a part, replaced whole: written aside, then renamed over (no backup copy left in the user's folder). */
function writeNote(file: string, text: string): void {
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(3).toString('hex')}`;
  try { fs.writeFileSync(tmp, text, { flag: 'wx' }); fs.renameSync(tmp, file); }
  catch (error) { removeQuietly(tmp); throw error; }
}

async function hashFile(file: string, hash: Hash, signal: AbortSignal): Promise<number> {
  const stream = fs.createReadStream(file, { highWaterMark: 1 << 20 });
  let n = 0;
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      if (signal.aborted) throw new Error('stopped');
      hash.update(chunk); n += chunk.length;
    }
  } finally { stream.destroy(); }
  return n;
}

/** Put a finished part in place under its name, never over a file: a hard link (which fails if the name exists), else a
 * rename after one more look (a drive without hard links, such as exFAT). */
function place(part: string, target: string): void {
  try { fs.linkSync(part, target); removeQuietly(part); return; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw coded(`A file named ${path.basename(target)} appeared meanwhile. Nothing was overwritten; the download stays as ${path.basename(part)}.`, 'CONFLICT'); }
  if (exists(target)) throw coded(`A file named ${path.basename(target)} appeared meanwhile. Nothing was overwritten; the download stays as ${path.basename(part)}.`, 'CONFLICT');
  fs.renameSync(part, target);
}

/** Which profiles name which files: the model, the vision projector and draft model fields (cockpit plan C2), and any
 * argument that is a path. */
function usesOf(profiles: readonly ProfileView[]): Map<string, ModelUse[]> {
  const out = new Map<string, ModelUse[]>();
  for (const v of profiles) {
    const p = v.profile, use: ModelUse = { profileId: p.id, name: p.name, state: v.state };
    const named = [p.model, ...(p.projector ? [p.projector] : []), ...(p.speculative?.draftModel ? [p.speculative.draftModel] : []), ...p.extraArgs.map(a => a.replace(/^--?[\w-]+=/, ''))].filter(x => absolute(x));
    for (const f of named) { const k = keyOf(f); out.set(k, [...(out.get(k) ?? []), use]); }
  }
  return out;
}
