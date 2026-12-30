import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { coded } from '../lib/http.js';
import { writeFileDurable } from '../lib/durable-write.js';
import { gitExecutable } from '../lib/git-safety.js';
import { defaultWorktreesRoot, earlierWorktreesRoots } from '../lib/user-paths.js';
import { climbsOut, isInside, looksLikeSecretPath, realpathLenient } from '../lib/paths.js';
import { withoutServiceSecrets } from '../lib/service-secrets.js';
import { applyHunks, hunkContext, parseHunks, verifiedHunks, type Hunk } from './hunks.js';

const DEVICE = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i;
const PROTECTED_SEGMENT = /^(?:\.git|\.claude|\.codex|\.ssh|\.aws|\.azure|\.kube|\.docker|\.gnupg)$/i;
/**
 * Why a worktree path can never be integrated into the project (2026-10-10): not a plain relative path, a Windows name
 * that cannot be written faithfully, repository metadata or tool configuration, a credentials-like file, or outside the
 * project folder when the project is one folder of a larger repository.
 */
export function unsafePath(p: string, projectRel = ''): string | undefined {
  if (!p || p.includes('\\') || p.includes('\0') || p.startsWith('/') || /^[a-z]:/i.test(p)) return 'Not a plain relative path inside the worktree.';
  const parts = p.split('/');
  if (parts.some(s => !s || s === '.' || s === '..')) return 'The path leaves its folder.';
  if (parts.some(s => /[<>:"|?*]/.test(s) || [...s].some(ch => ch.charCodeAt(0) < 32) || /[. ]$/.test(s) || DEVICE.test(s))) return 'Not a name Windows can write faithfully.';
  if (parts.some(s => PROTECTED_SEGMENT.test(s))) return 'Repository metadata and tool configuration are never integrated by Lattice Aspect.';
  if (looksLikeSecretPath(p)) return 'This looks like a credentials file; Lattice Aspect never integrates or shows it.';
  if (projectRel && p !== projectRel && !p.startsWith(`${projectRel}/`)) return 'Outside the project folder (another part of the repository).';
  return undefined;
}

/**
 * Agent worktrees for concurrent team work (2026-10-10). An editing teammate works in its own git worktree on its own
 * branch, so several writers run at once without sharing a folder (the writer fence is unchanged). A worktree starts
 * from a byte-exact snapshot of the project's working state, including the user's uncommitted and untracked work; the
 * snapshot is a commit object built from a temporary index, so the user's index, working tree and branches are never
 * touched. Reviewed changes come back through an explicit per-file three-way merge into the project: a file the project
 * changed in the same lines is a conflict that waits for a visible decision, never an overwrite.
 *
 * Everything is raw bytes (hash-object --no-filters, no checkout): line endings and attributes never rewrite content.
 * Ignored files (dependencies, build output, local secrets) are not copied into a worktree.
 */
export interface AgentWorktree { id?: string; path: string; cwd: string; branch: string; initialHead?: string; base: string; baseAt: string; repoTop: string; rel: string }
export type ChangeStatus = 'added' | 'modified' | 'deleted';
export interface WorktreeChange { path: string; status: ChangeStatus; binary?: boolean; adds?: number; dels?: number }
export interface WorktreeChanges { files: WorktreeChange[]; diff: string; truncated: boolean; at: string; snapshot: string }
export type MergeOutcome = 'applied' | 'merged' | 'unchanged' | 'conflict' | 'kept-project' | 'took-agent';
export interface MergeFile { path: string; status: ChangeStatus; outcome: MergeOutcome; detail?: string }
export interface IntegrationResult { state: 'integrated' | 'conflict' | 'nothing' | 'stale'; files: MergeFile[]; snapshot?: string; at: string }
export interface RefreshResult { files: MergeFile[]; conflicts: number; base: string; at: string }
export type Decision = 'project' | 'agent';
/** Entries a snapshot never copies: their bytes may live outside the folder (2026-10-10). */
export interface SnapshotSkip { path: string; kind: 'link' | 'submodule' | 'hardlink' | 'other' }
/**
 * One change in a teammate's worktree since its base, with content identities (git blob ids) so a decision made on it
 * can be checked against exactly these bytes later. `unsafe` changes are listed but can never be integrated.
 */
export interface ScanEntry {
  path: string; from?: string; status: 'added' | 'modified' | 'deleted' | 'renamed';
  kind: 'text' | 'binary' | 'link' | 'submodule' | 'other';
  base: string | null; after: string | null; adds?: number; dels?: number; size?: number; unsafe?: string;
}
export interface WorktreeScan { entries: ScanEntry[]; snapshot: string; base: string; at: string; truncated: boolean }
/** A file's change for review: its hunks (when hunk selection is verifiable) with a little context, or why not. */
export interface FileDiff {
  path: string; from?: string; status: ScanEntry['status']; kind: ScanEntry['kind']; base: string | null; after: string | null;
  hunks: Array<{ id: string; header: string; before: string[]; lines: Array<{ t: ' ' | '-' | '+'; s: string }>; after: string[] }>;
  selectable: boolean; note?: string; truncated: boolean; sizes?: { base?: number; after?: number };
  baseRef?: string;
  headRef?: string;
  repositoryKey?: string;
  afterBlobSha?: string | null;
  afterSnapshotSha?: string;
  worktreeId?: string;
}
/** What to integrate: each file with the content it was approved at, optionally only some hunks, and a conflict decision. */
export interface Selection { files: Array<{ path: string; after: string | null; hunks?: string[]; decision?: Decision }> }
/** Several agents' changes merged in memory (WorktreeService.combine): what each file became, the conflicts (who, and with
 * whom), what is never integrated, and the merged bytes per path (null: removed). */
export interface CombineResult {
  files: Array<{ path: string; who: string; status: ChangeStatus; outcome: MergeOutcome; adds?: number; dels?: number }>;
  conflicts: Array<{ path: string; who: string; with: string[]; detail: string }>;
  leftOut: Array<{ path: string; who: string; why: string }>;
  contents: Map<string, Buffer | null>;
}
export interface SelectiveResult extends IntegrationResult {
  worktree?: AgentWorktree;
  /** Per file: the project's bytes before and after (sha256), how many hunks were taken, and (hunks) the blob the
   * worktree's base now holds for it, so the hunks left behind stay a pending change. */
  applied?: Array<{ path: string; from?: string; before: string | null; after: string | null; hunks?: string; nextBase?: string | null }>;
}

const TIMEOUT = 120_000, EXIT_GRACE = 1500, DIFF_CHARS = 24_000;
const now = () => new Date().toISOString();
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const binary = (b?: Buffer | null) => !!b && b.subarray(0, 8000).includes(0);
const same = (a?: Buffer | null, b?: Buffer | null) => (a ?? null) === null ? (b ?? null) === null : !!b && a!.equals(b);
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'project';
const real = (p: string) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
const samePath = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
/** Where a copy waits while its files are deleted: beside its own place, so it can go back. */
const asideOf = (dir: string) => `${dir}.removing`;

/**
 * Canonical normalized repository identity for a filesystem repo top (POSIX slashes, realpath-resolved,
 * trailing slash stripped, lowercased on Windows). Ensures Changes Inspector, Diff Review, Editor, and
 * worktree reconciliation agree on one exact `repositoryKey` for a repository.
 */
export function canonicalRepositoryKey(repoPath: string): string {
  const trimmed = repoPath.trim();
  if (!trimmed) return '';
  const resolved = realpathLenient(trimmed);
  let normalized = resolved.replace(/\\/g, '/');
  if (normalized.length > 1 && !/^[a-z]:\/$/i.test(normalized)) {
    normalized = normalized.replace(/\/+$/, '');
  }
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/** Normalizes a repository key if it looks like an absolute filesystem path; leaves logical keys untouched. */
export function normalizeRepositoryKey(key: string): string {
  const trimmed = key.trim();
  if (!trimmed) return '';
  if (path.isAbsolute(trimmed) || /^[a-z]:[\\/]/i.test(trimmed)) {
    return canonicalRepositoryKey(trimmed);
  }
  return trimmed;
}

/** Deterministic, path-sanitized worktree identity (`wt_<16-hex>`) derived from the worktree's canonical path. */
export function worktreeIdentity(wt: Pick<AgentWorktree, 'id' | 'path'>): string {
  if (wt.id?.trim()) return wt.id.trim();
  return `wt_${sha(canonicalRepositoryKey(wt.path)).slice(0, 16)}`;
}

/** Windows: a git that has exited sometimes never ends its pipes, so 'close' never fires and the caller waited out the whole
 * timeout on a finished process (measured 2026-10-30: 118 s, about 1 run in 3, any git command). Its exit is the finish; the
 * grace only lets output already written drain (measured: complete every time). Returns the cleanup for an ordinary close. */
export function finishOnExit(child: ChildProcess, graceMs: number): () => void {
  let grace: NodeJS.Timeout | undefined, closed = false;
  child.once('close', () => { closed = true; clearTimeout(grace); });
  child.once('exit', (code, signal) => { if (!closed) grace = setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); child.stdin?.destroy(); child.emit('close', code, signal); }, graceMs); });
  return () => { closed = true; clearTimeout(grace); };
}

export interface WorktreePoolBackend {
  isUseEnabled(): boolean;
  assertCanUseWorktreePath?(input: { teamKey: string; handle: string; targetDir: string; targetBranch: string }): void;
  claimPrepared(input: { projectRoot: string; teamKey: string; handle: string; avail: { top: string; rel: string; common: string }; targetDir: string; targetBranch: string }): Promise<AgentWorktree | undefined>;
  locateOwned?(input: { projectRoot: string; teamKey: string; handle: string; avail: { top: string; rel: string; common: string } }): { path: string; branch: string } | undefined;
  onWorktreeDiscarded?(rec: { path: string; branch: string }): Promise<void> | void;
}
export interface WorktreeAdoptFallback {
  readonly path: string;
  readonly branch: string;
  readonly unresolved?: boolean;
  readonly reason?: string;
  readonly staleMetadataPaths?: readonly string[];
  readonly markerDurable?: boolean;
  readonly markerPaths?: readonly string[];
  readonly markerWriteErrors?: readonly string[];
}
const FAIL_CLOSED_WORKTREE_ERROR = Symbol.for('lattice.worktree.failClosed');
export function markFailClosedWorktreeError<T extends Error>(err: T, details?: { adoptedFallback?: WorktreeAdoptFallback }): T {
  Object.defineProperty(err, FAIL_CLOSED_WORKTREE_ERROR, { value: true, enumerable: false, configurable: true });
  if (details?.adoptedFallback !== undefined) {
    (err as T & { adoptedFallback?: WorktreeAdoptFallback }).adoptedFallback = details.adoptedFallback;
  }
  return err;
}
export function isFailClosedWorktreeError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as Record<PropertyKey, unknown>)[FAIL_CLOSED_WORKTREE_ERROR] === true);
}
export interface WorktreeRevisionShiftEvent {
  readonly worktree: AgentWorktree;
  readonly worktreeId?: string;
  readonly previousBase: string;
  readonly nextBase: string;
  readonly changedFiles: readonly { readonly path: string; readonly status: ChangeStatus }[];
  readonly previousFileSnapshots?: Readonly<Record<string, string | null>>;
  readonly reason: 'refresh' | 'integrate';
  readonly projectRel?: string;
  readonly repositoryRoot?: string;
}

export class WorktreeService {
  readonly root: string;
  /** Default roots of earlier builds (2026-12-30): a worktree made there stays there and stays ours; new ones go under root. */
  private readonly earlier: readonly string[];
  private readonly hooks: string;
  private readonly tmp: string;
  private pool?: WorktreePoolBackend;
  private readonly revisionListeners = new Set<(event: WorktreeRevisionShiftEvent) => Promise<void> | void>();
  private readonly memoryUnresolvedMarkers = new Map<string, { at: string; path: string; reason: string; markerWriteErrors: string[] }>();
  constructor(private readonly opts: { root?: string; earlierRoots?: readonly string[]; sourceCheckout?: () => string | undefined; privatePaths?: () => string[]; writeMarker?: (file: string, content: string) => void } = {}) {
    this.root = path.resolve(this.opts.root ?? defaultWorktreesRoot());
    this.earlier = (this.opts.earlierRoots ?? (this.opts.root ? [] : earlierWorktreesRoots())).map(dir => path.resolve(dir));
    this.hooks = path.join(this.root, '.no-hooks');
    this.tmp = path.join(this.root, '.tmp');
  }
  /** Attaches an optional WorktreePrepPool backend (gated behind LATTICE_NATIVE_WORKTREE_POOL_USE; default OFF). */
  attachPool(backend: WorktreePoolBackend | undefined): void { this.pool = backend; }
  /** Subscribes to worktree base revision moves (refresh / integrateSelected) for revision-bound annotation reconciliation. */
  onRevisionMoved(listener: (event: WorktreeRevisionShiftEvent) => Promise<void> | void): () => void {
    this.revisionListeners.add(listener);
    return () => { this.revisionListeners.delete(listener); };
  }
  private async emitRevisionMoved(event: WorktreeRevisionShiftEvent): Promise<void> {
    if (!this.revisionListeners.size || event.previousBase === event.nextBase) return;
    for (const listener of [...this.revisionListeners]) {
      try { await listener(event); }
      catch (err) { console.warn(`[worktrees] revision-shift listener failed: ${(err as Error).message}`); }
    }
  }
  private isSourceCheckout(dir: string) {
    const source = this.opts.sourceCheckout?.();
    return !!source && samePath(dir, source);
  }
  private sourcePrivatePaths(dir: string) {
    return this.isSourceCheckout(dir) ? (this.opts.privatePaths?.() ?? []).map(realpathLenient) : [];
  }
  private linkSourceDependencies(top: string, dir: string) {
    if (!this.isSourceCheckout(top)) return;
    const link = path.join(dir, 'node_modules'), source = path.join(top, 'node_modules');
    if (fs.lstatSync(link, { throwIfNoEntry: false }) || !fs.lstatSync(source, { throwIfNoEntry: false })) return;
    const resolved = real(source);
    if (path.basename(resolved).toLowerCase() !== 'node_modules' || this.sourcePrivatePaths(top).some(root => isInside(root, resolved) || isInside(resolved, root))) return;
    if (fs.statSync(resolved, { throwIfNoEntry: false })?.isDirectory()) fs.symlinkSync(resolved, link, process.platform === 'win32' ? 'junction' : 'dir');
  }
  private unlinkSourceDependencies(top: string, dir: string) {
    if (!this.isSourceCheckout(top)) return;
    const link = path.join(dir, 'node_modules');
    if (fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() && samePath(real(link), real(path.join(top, 'node_modules')))) fs.unlinkSync(link);
  }

  /** Git with the user's own configuration, but no hooks, no fsmonitor and no line-ending conversion for these calls, and paths past Windows' 260 characters. */
  private env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    return { ...withoutServiceSecrets(process.env), GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_AUTHOR_NAME: 'Agentic OS', GIT_AUTHOR_EMAIL: 'agentic-os@localhost', GIT_COMMITTER_NAME: 'Agentic OS', GIT_COMMITTER_EMAIL: 'agentic-os@localhost', ...extra };
  }
  private args(args: string[]) { fs.mkdirSync(this.hooks, { recursive: true }); return ['-c', `core.hooksPath=${this.hooks}`, '-c', 'core.fsmonitor=false', '-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', '-c', 'core.longpaths=true', ...args]; }
  private run(cwd: string, args: string[], opts: { input?: Buffer | string; env?: Record<string, string>; ok?: number[] } = {}): Promise<{ out: Buffer; code: number }> {
    return new Promise((resolve, reject) => {
      // git by its absolute path, never a git.exe in the project's folder (lib/git-safety.ts)
      const exe = gitExecutable();
      if (!exe) return reject(coded(`git ${args[0]} could not start: git was not found on an absolute PATH entry.`, 'UNAVAILABLE'));
      const child = spawn(exe, this.args(args), { cwd, env: this.env(opts.env), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      const out: Buffer[] = [], err: Buffer[] = []; let size = 0;
      const timer = setTimeout(() => { child.kill(); reject(coded(`git ${args[0]} timed out.`, 'UNAVAILABLE')); }, TIMEOUT);
      child.stdout.on('data', (b: Buffer) => { size += b.length; if (size <= 512 * 1024 * 1024) out.push(b); });
      child.stderr.on('data', (b: Buffer) => err.push(b));
      child.on('error', (e) => { clearTimeout(timer); reject(coded(`git could not start: ${e.message}`, 'UNAVAILABLE')); });
      const clearExit = finishOnExit(child, EXIT_GRACE);
      child.once('close', (code) => {
        clearTimeout(timer); clearExit();
        if (code !== 0 && !(opts.ok ?? []).includes(code ?? -1)) return reject(coded(`git ${args[0]} failed: ${Buffer.concat(err).toString('utf8').trim().slice(0, 400) || `exit ${code}`}`, 'UNAVAILABLE'));
        resolve({ out: Buffer.concat(out), code: code ?? 0 });
      });
      child.stdin.on('error', () => undefined);
      child.stdin.end(opts.input ?? '');
    });
  }
  private async text(cwd: string, args: string[], opts: Parameters<WorktreeService['run']>[2] = {}) { return (await this.run(cwd, args, opts)).out.toString('utf8').trim(); }

  /** Whether a project folder can get agent worktrees: a git work tree with a resolvable repository. */
  async available(projectRoot: string): Promise<{ ok: true; top: string; rel: string; common: string } | { ok: false; reason: string }> {
    try {
      const top = real(await this.text(projectRoot, ['rev-parse', '--show-toplevel']));
      const common = real(path.resolve(projectRoot, await this.text(projectRoot, ['rev-parse', '--git-common-dir'])));
      const rel = path.relative(top, real(projectRoot));
      if (climbsOut(rel) || path.isAbsolute(rel)) return { ok: false, reason: 'The project folder is outside its repository.' };
      if ([this.root, ...this.earlier].some(root => isInside(root, top) || isInside(top, root))) return { ok: false, reason: 'The project overlaps the agent worktree folder.' };
      return { ok: true, top, rel, common };
    } catch { return { ok: false, reason: 'This project folder is not a git repository, so editing teammates cannot get their own worktrees. They share the folder and take turns writing.' }; }
  }

  /**
   * A commit holding the folder's exact working bytes (tracked and untracked, not ignored), built in a temporary index.
   * Links (symbolic links, junctions, anything beneath one), submodules, hard-linked files and other special entries
   * are never snapshotted: their bytes may live outside the folder. They are reported in `skipped` (2026-10-10).
   */
  async snapshot(dir: string, message: string, opts: { agent?: boolean } = {}): Promise<{ commit: string; files: number; skipped: SnapshotSkip[] }> {
    const ownSource = this.isSourceCheckout(dir), privatePaths = this.sourcePrivatePaths(dir);
    const listed = (await this.run(dir, ['ls-files', '-co', '--exclude-standard', '-z'])).out.toString('utf8').split('\0').filter(Boolean);
    const staged = new Map<string, string>();
    for (const line of (await this.run(dir, ['ls-files', '-s', '-z'])).out.toString('utf8').split('\0').filter(Boolean)) { const m = /^(\d{6}) [0-9a-f]+ \d\t(.+)$/s.exec(line); if (m) staged.set(m[2]!, m[1]!); }
    const skipped = new Map<string, SnapshotSkip>(), dirs = new Map<string, string | undefined>();
    const skip = (p: string, kind: SnapshotSkip['kind']) => { if (!skipped.has(p)) skipped.set(p, { path: p, kind }); return false; };
    // The first linked directory on the way to a file (cached per directory): its files are outside the folder's own tree.
    const linkedParent = (p: string): string | undefined => {
      const parts = p.split('/'); let rel = '';
      for (let i = 0; i < parts.length - 1; i++) {
        rel = rel ? `${rel}/${parts[i]}` : parts[i]!;
        if (!dirs.has(rel)) { let link: string | undefined; try { if (fs.lstatSync(path.join(dir, rel)).isSymbolicLink()) link = rel; } catch { link = rel; } dirs.set(rel, link); }
        const hit = dirs.get(rel); if (hit) return hit;
      }
      return undefined;
    };
    const files = [...new Set(listed)].filter((p) => {
      if (ownSource && (looksLikeSecretPath(p) || privatePaths.some(root => isInside(root, path.join(dir, p))))) return false;
      if (p.includes('\n')) return skip(p, 'other');
      if (staged.get(p) === '160000') return skip(p, 'submodule');
      if (staged.get(p) === '120000') return skip(p, 'link');
      const parent = linkedParent(p); if (parent) return skip(parent, 'link');
      try {
        const st = fs.lstatSync(path.join(dir, p));
        if (st.isSymbolicLink()) return skip(p, 'link');
        if (!st.isFile()) return skip(p, 'other');
        // In an agent's worktree a hard link could carry another file's bytes; a user's own project keeps its files.
        if ((opts.agent || ownSource) && st.nlink > 1) return skip(p, 'hardlink');
        return true;
      } catch { return false; }
    });
    const hashes = files.length ? (await this.run(dir, ['hash-object', '--no-filters', '-w', '--stdin-paths'], { input: files.join('\n') + '\n' })).out.toString('utf8').trim().split(/\r?\n/) : [];
    if (hashes.length !== files.length) throw coded('Snapshot hashing returned an unexpected result.', 'UNAVAILABLE');
    fs.mkdirSync(this.tmp, { recursive: true });
    const index = path.join(this.tmp, `${randomUUID()}.index`);
    try {
      const env = { GIT_INDEX_FILE: index };
      await this.run(dir, ['read-tree', '--empty'], { env });
      if (files.length) await this.run(dir, ['update-index', '-z', '--add', '--index-info'], { env, input: files.map((p, i) => `${staged.get(p) === '100755' ? '100755' : '100644'} ${hashes[i]}\t${p}\0`).join('') });
      const tree = await this.text(dir, ['write-tree'], { env });
      const head = (await this.run(dir, ['rev-parse', '--verify', '-q', 'HEAD'], { ok: [1] })).out.toString('utf8').trim();
      const commit = await this.text(dir, ['commit-tree', tree, ...(head ? ['-p', head] : []), '-m', message]);
      return { commit, files: files.length, skipped: [...skipped.values()] };
    } finally { fs.rmSync(index, { force: true }); }
  }

  private repoName(top: string, common: string) { return `${slug(path.basename(top))}-${sha(common.toLowerCase()).slice(0, 6)}`; }
  /** The folder this service keeps one repository's agent worktrees in, whether or not it exists yet (the checkout
   * inventory looks there for folders git no longer lists, upgrade plan 1.6). Creates nothing. */
  repoFolder(top: string, common: string): string { return path.join(real(this.root), this.repoName(top, common)); }
  /** The same, with the folders earlier builds kept that repository's worktrees in. */
  repoFolders(top: string, common: string): string[] { return [this.root, ...this.earlier].map(root => path.join(real(root), this.repoName(top, common))); }
  /** Whether this folder is under one of this service's roots (and is not a root itself). */
  private under(dir: string): boolean { return [this.root, ...this.earlier].some(root => isInside(real(root), real(dir)) && !samePath(real(root), real(dir))); }
  private place(top: string, common: string, teamKey: string, handle: string) {
    const repo = this.repoName(top, common), team = sha(teamKey).slice(0, 8);
    // The resolved root: a packaged parent process may redirect the spelled folder elsewhere (MSIX file virtualization).
    fs.mkdirSync(this.root, { recursive: true });
    const at = (root: string) => path.join(real(root), repo, `${team}-${handle}`), live = (dir: string | undefined) => !!dir && fs.existsSync(path.join(dir, '.git'));
    // a teammate whose worktree an earlier build made keeps it: its branch is checked out there
    const kept = this.earlier.map(at).find(dir => live(dir) || live(this.read(`${dir}.json`)?.path));
    return { dir: kept ?? at(this.root), branch: `agentic-os/${team}/${handle}` };
  }

  /** The teammate's worktree, created once per (project, team, handle). Retries return the same worktree. Two calls for
   * the same folder at once run one after the other, so the second finds the first's worktree (2026-11-20).
   * When LATTICE_NATIVE_WORKTREE_POOL_USE is ON and a pool backend is attached, asks the pool for a prepared worktree
   * first and falls back cleanly to creating one directly. */
  async ensure(input: { projectRoot: string; teamKey: string; handle: string }, opts?: { bypassPool?: boolean; signal?: AbortSignal }): Promise<AgentWorktree> {
    if (!/^[a-z][a-z0-9-]{0,23}$/.test(input.handle)) throw coded('A worktree needs a valid @handle.', 'BAD_REQUEST');
    const avail = await this.available(input.projectRoot);
    if (!avail.ok) throw coded(avail.reason, 'UNSUPPORTED');
    const { dir, branch } = this.place(avail.top, avail.common, input.teamKey, input.handle);
    const key = path.resolve(dir).toLowerCase(), before = this.ensuring.get(key);
    const isPoolInternal = input.teamKey.startsWith('pool:');
    const tryPool = !opts?.bypassPool && !isPoolInternal && !!this.pool?.isUseEnabled();
    const job = (before ?? Promise.resolve()).catch(() => undefined).then(async () => {
      if (!isPoolInternal) {
        this.pool?.assertCanUseWorktreePath?.({ teamKey: input.teamKey, handle: input.handle, targetDir: dir, targetBranch: branch });
        this.assertNoUnresolvedMarker(dir);
      }
      if (!fs.existsSync(path.join(dir, '.git'))) {
        const recorded = await this.resolveRecordedWorktree(avail, dir);
        if (recorded) {
          if (!isPoolInternal) {
            this.pool?.assertCanUseWorktreePath?.({ teamKey: input.teamKey, handle: input.handle, targetDir: recorded.path, targetBranch: recorded.branch });
            this.assertNoUnresolvedMarker(recorded.path);
          }
          this.linkSourceDependencies(avail.top, recorded.path);
          return recorded;
        }
        if (!isPoolInternal) {
          const owned = this.pool?.locateOwned?.({ projectRoot: input.projectRoot, teamKey: input.teamKey, handle: input.handle, avail });
          if (owned?.path) this.assertNoUnresolvedMarker(owned.path);
        }
        if (tryPool) {
          try {
            const claimed = await this.pool?.claimPrepared({ projectRoot: input.projectRoot, teamKey: input.teamKey, handle: input.handle, avail, targetDir: dir, targetBranch: branch });
            if (claimed) return claimed;
          } catch (err) {
            if (isFailClosedWorktreeError(err)) throw err;
            console.warn(`[worktrees] pool claim fell back to direct creation: ${(err as Error).message}`);
          }
        }
      }
      return this.ensureAt(avail, dir, branch, input.handle, opts?.signal);
    });
    this.ensuring.set(key, job);
    try { return await job; } finally { if (this.ensuring.get(key) === job) this.ensuring.delete(key); }
  }
  private readonly ensuring = new Map<string, Promise<AgentWorktree>>();
  private unresolvedMarkerPath(dir: string): string {
    return `${dir}.unresolved.json`;
  }
  private readUnresolvedMarker(dir: string): { at: string; path: string; reason: string; inMemoryOnly?: boolean } | undefined {
    const resolved = path.resolve(dir);
    const realDir = real(dir);
    const candidates = samePath(realDir, resolved)
      ? [this.unresolvedMarkerPath(resolved)]
      : [this.unresolvedMarkerPath(realDir), this.unresolvedMarkerPath(resolved)];
    for (const candidate of candidates) {
      try {
        fs.lstatSync(candidate);
      } catch (statErr) {
        const code = (statErr as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT') continue;
        return {
          at: '',
          path: resolved,
          reason: `Unable to inspect unresolved adoption rollback marker (${candidate}): ${code || (statErr as Error)?.message || 'unknown error'}`,
        };
      }
      try {
        const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8')) as { at?: unknown; path?: unknown; reason?: unknown } | null;
        if (parsed && typeof parsed === 'object') {
          return {
            at: typeof parsed.at === 'string' ? parsed.at : '',
            path: typeof parsed.path === 'string' && parsed.path ? parsed.path : resolved,
            reason: typeof parsed.reason === 'string' && parsed.reason ? parsed.reason : 'Unresolved adoption rollback marker present.',
          };
        }
      } catch {
        // Unreadable or malformed marker still fails closed.
      }
      return { at: '', path: resolved, reason: 'Unresolved adoption rollback marker present (unreadable or malformed).' };
    }
    const mem = this.memoryUnresolvedMarkers.get(resolved.toLowerCase()) ?? this.memoryUnresolvedMarkers.get(realDir.toLowerCase());
    if (mem) {
      return { at: mem.at, path: mem.path, reason: mem.reason, inMemoryOnly: true };
    }
    return undefined;
  }
  private writeUnresolvedMarker(dirs: readonly string[], reason: string): {
    durable: boolean;
    markerPaths: string[];
    writtenPaths: string[];
    writeErrors: string[];
  } {
    const stampedAt = now();
    const uniqueDirs: string[] = [];
    const seenDirKeys = new Set<string>();
    const addDir = (d: string) => {
      const norm = path.resolve(d);
      const key = norm.toLowerCase();
      if (!seenDirKeys.has(key)) {
        seenDirKeys.add(key);
        uniqueDirs.push(norm);
      }
    };
    for (const d of dirs) {
      if (!d) continue;
      addDir(d);
      addDir(real(d));
    }
    const writer = this.opts.writeMarker ?? writeFileDurable;
    const markerPaths: string[] = [];
    const writtenPaths: string[] = [];
    const writeErrors: string[] = [];
    for (const d of uniqueDirs) {
      const file = this.unresolvedMarkerPath(d);
      markerPaths.push(file);
      const payload = JSON.stringify({ at: stampedAt, path: d, reason }, null, 1);
      try {
        writer(file, payload);
        writtenPaths.push(file);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        const msg = (err as Error)?.message || String(err);
        writeErrors.push(`${file}: ${code ? `${code}: ` : ''}${msg}`);
      }
    }
    const durable = writeErrors.length === 0;
    if (!durable) {
      const memReason = `${reason} [durable marker write failed: ${writeErrors.join('; ')}; in-process guard active, cross-restart protection not guaranteed]`;
      for (const d of uniqueDirs) {
        this.memoryUnresolvedMarkers.set(d.toLowerCase(), {
          at: stampedAt,
          path: d,
          reason: memReason,
          markerWriteErrors: [...writeErrors],
        });
      }
      console.warn(`[worktrees] failed to persist durable unresolved rollback marker(s): ${writeErrors.join('; ')}`);
    }
    return { durable, markerPaths, writtenPaths, writeErrors };
  }
  /** Fails closed with coded CONFLICT if `dir` has a persisted, unreadable/non-ENOENT, or in-process unresolved rollback marker. */
  assertNoUnresolvedMarker(dir: string): void {
    const u = this.readUnresolvedMarker(dir);
    if (!u) return;
    if (u.inMemoryOnly) {
      throw markFailClosedWorktreeError(
        coded(`A previous worktree pool adoption rollback at ${dir} left its state unresolved and its durable marker ${dir}.unresolved.json could not be written (${u.reason}). An in-process fail-closed guard is holding this path (cross-restart protection is not guaranteed until disk writes succeed and the folder is manually inspected). Nothing was changed.`, 'CONFLICT'),
        { adoptedFallback: { path: u.path, branch: '', unresolved: true, reason: u.reason, markerDurable: false } },
      );
    }
    throw markFailClosedWorktreeError(
      coded(`A previous worktree pool adoption rollback at ${dir} left its state unresolved (${u.reason}). Inspect or recover that folder and remove ${dir}.unresolved.json before retrying. Nothing was changed.`, 'CONFLICT'),
      { adoptedFallback: { path: u.path, branch: '', unresolved: true, reason: u.reason } },
    );
  }
  /** Read-only helper returning the live checked-out HEAD branch name for `dir`, or undefined if detached/unverifiable. */
  readHeadBranch(dir: string): string | undefined {
    try {
      const branch = this.gitSync(dir, ['symbolic-ref', '-q', '--short', 'HEAD']);
      return branch || undefined;
    } catch {
      return undefined;
    }
  }
  private async ensureAt(avail: { top: string; rel: string; common: string }, dir: string, branch: string, handle: string, signal?: AbortSignal): Promise<AgentWorktree> {
    const meta = `${dir}.json`;
    if (fs.existsSync(path.join(dir, '.git'))) {
      this.assertNoUnresolvedMarker(dir);
      const recorded = this.read(meta);
      if (recorded && recorded.branch !== branch) {
        throw coded(`A worktree at ${dir} is recorded for branch "${recorded.branch}" instead of "${branch}". Nothing was changed.`, 'CONFLICT');
      }
      const wtCommon = await this.repoCommonDir(dir);
      if (recorded && wtCommon && samePath(wtCommon, avail.common)) {
        this.linkSourceDependencies(avail.top, dir);
        return recorded;
      }
      // undoAdd kept an unfinished copy because it may hold changes, so it has a folder and a branch but no record.
      if (!recorded && wtCommon && samePath(wtCommon, avail.common)) {
        throw coded(`An earlier working copy for @${handle} was never finished and may hold changes. Check the files in ${dir}. When you no longer need them, remove that working copy and its branch ${branch} in Git, then try again. Nothing was changed.`, 'CONFLICT');
      }
      throw coded(`A folder already exists at ${dir} that is not this project's agent worktree. Nothing was changed.`, 'CONFLICT');
    }
    if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw coded(`${dir} exists and is not empty. Nothing was changed.`, 'CONFLICT');
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    await this.clearLeftBranch(avail.top, dir, branch);
    signal?.throwIfAborted();
    const snap = await this.snapshot(avail.top, `Lattice Aspect snapshot for @${handle}: the project's working state, including uncommitted work`);
    // The last safe cancellation point. After add, finish writing the record or roll back normally.
    signal?.throwIfAborted();
    await this.run(avail.top, ['worktree', 'add', '--no-checkout', '-b', branch, dir, snap.commit]);
    const realDir = real(dir);
    const rec: AgentWorktree = {
      id: worktreeIdentity({ path: realDir }),
      path: realDir,
      cwd: path.join(realDir, avail.rel),
      branch,
      initialHead: snap.commit,
      base: snap.commit,
      baseAt: now(),
      repoTop: avail.top,
      rel: avail.rel,
    };
    try {
      // Initialize only the new checkout’s index before copying. A later staging operation must never be reset.
      await this.run(dir, ['read-tree', snap.commit]);
      await this.copyFrom(avail.top, dir, snap.commit);
      this.linkSourceDependencies(avail.top, rec.path);
      this.write(meta, rec);
      return rec;
    } catch (err) {
      await this.undoAdd(rec);
      throw err;
    }
  }
  /** The folder is gone but its branch is not (removed by hand, or a reset PC). A branch that still holds only the
   * snapshot we started it from is cleared, as discard() would. One that moved, or that no record explains, is kept. */
  private async clearLeftBranch(repoTop: string, dir: string, branch: string) {
    const tip = await this.text(repoTop, ['for-each-ref', '--format=%(objectname)', `refs/heads/${branch}`]);
    if (!tip) return;
    const old = this.read(`${dir}.json`);
    if (!old || old.branch !== branch || !samePath(old.path, dir) || tip !== (old.initialHead ?? old.base)) {
      throw coded(`The branch ${branch} is left from an earlier working copy and may hold commits. Merge, rename or delete it in Git, then try again. Nothing was changed.`, 'CONFLICT');
    }
    await this.run(repoTop, ['worktree', 'remove', dir], { ok: [128] }); // Git may still list the missing folder
    await this.run(repoTop, ['update-ref', '-d', `refs/heads/${branch}`, tip]);
  }
  /** Only the new checkout can be incomplete. Even here, never delete extra files, staged changes or an advanced ref. */
  private async undoAdd(wt: AgentWorktree) {
    try {
      const { path: dir, repoTop, branch, base } = wt;
      if (!samePath(await this.common(dir), await this.common(repoTop)) || !await this.matchesSnapshot(wt, true)) {
        console.warn(`[worktrees] Incomplete working copy may contain changes. Kept ${dir} and ${branch} for review.`);
        return;
      }
      this.unlinkSourceDependencies(repoTop, dir);
      const kept = await this.clearCopy(wt, dir, true); // it may have stopped before all of its files arrived
      if (kept) throw Error(kept);
      await this.run(repoTop, ['worktree', 'remove', dir]);
      await this.run(repoTop, ['update-ref', '-d', `refs/heads/${branch}`, base]);
    } catch (e) {
      console.warn(`[worktrees] Could not take back ${wt.path}: ${(e as Error).message}`);
    }
  }
  /** Resolves an existing live worktree referenced by durable `${dir}.json` metadata (canonical or pre-existing pooled pointer). */
  private async resolveRecordedWorktree(avail: { top: string; rel: string; common: string }, dir: string): Promise<AgentWorktree | undefined> {
    const recorded = this.read(`${dir}.json`);
    if (!recorded?.path || !recorded.branch) return undefined;
    const recPath = path.resolve(recorded.path);
    if (!this.under(recPath)) return undefined;
    if (!fs.existsSync(path.join(recPath, '.git'))) return undefined;
    const described = this.describe(recPath);
    if (!described || described.branch !== recorded.branch) return undefined;
    try {
      if (!samePath(await this.common(recPath), avail.common)) return undefined;
    } catch {
      return undefined;
    }
    return { ...described, cwd: path.join(described.path, avail.rel), rel: avail.rel };
  }
  /** Safely adopts a freshly claimed prepared worktree into its canonical team-and-handle `{ dir, branch }`.
   * Never overwrites or discards any existing teammate folder, branch, or uncommitted edits if adoption fails. */
  async adoptPrepared(wt: AgentWorktree, target: { avail: { top: string; rel: string; common: string }; dir: string; branch: string }): Promise<AgentWorktree> {
    const poolPath = real(wt.path), targetDir = path.resolve(target.dir);
    const rootReal = real(this.root);
    if (!isInside(rootReal, poolPath) || samePath(rootReal, poolPath)) throw coded('Prepared worktree is outside this service root.', 'CONFLICT');
    if (!isInside(rootReal, targetDir) || samePath(rootReal, targetDir)) throw coded('Target worktree path is outside this service root.', 'CONFLICT');
    if (!fs.existsSync(path.join(poolPath, '.git'))) throw coded(`Prepared worktree at ${poolPath} is missing.`, 'NOT_FOUND');
    const described = this.describe(poolPath);
    if (!described || described.branch !== wt.branch) throw coded('Prepared worktree record does not match its branch.', 'CONFLICT');
    if (!samePath(await this.common(poolPath), target.avail.common)) throw coded('Prepared worktree belongs to a different repository.', 'CONFLICT');
    if (samePath(poolPath, targetDir) && wt.branch === target.branch) {
      const rec: AgentWorktree = { ...described, path: poolPath, cwd: path.join(poolPath, target.avail.rel), branch: target.branch, repoTop: target.avail.top, rel: target.avail.rel };
      this.linkSourceDependencies(target.avail.top, poolPath);
      this.write(`${targetDir}.json`, rec);
      return rec;
    }
    if (fs.existsSync(path.join(targetDir, '.git'))) throw coded(`A worktree already exists at ${targetDir}. Nothing was changed.`, 'CONFLICT');
    if (fs.existsSync(targetDir)) {
      const st = fs.lstatSync(targetDir);
      if (!st.isDirectory() || fs.readdirSync(targetDir).length > 0) throw coded(`${targetDir} exists and is not empty. Nothing was changed.`, 'CONFLICT');
      fs.rmdirSync(targetDir);
    }
    if (wt.branch !== target.branch) {
      const branchCheck = await this.run(target.avail.top, ['rev-parse', '--verify', '--quiet', `refs/heads/${target.branch}`], { ok: [1] });
      if (branchCheck.code === 0) throw coded(`Branch ${target.branch} already exists. Nothing was changed.`, 'CONFLICT');
    }
    fs.mkdirSync(path.dirname(targetDir), { recursive: true });
    this.unlinkSourceDependencies(target.avail.top, poolPath);
    let moved = false;
    let branchRenamed = false;
    let targetMetaWritten = false;
    let adoptedPath: string | undefined;
    try {
      if (!samePath(poolPath, targetDir)) {
        await this.run(target.avail.top, ['worktree', 'move', poolPath, targetDir]);
        moved = true;
      }
      if (wt.branch !== target.branch) {
        await this.run(target.avail.top, ['branch', '-m', wt.branch, target.branch]);
        branchRenamed = true;
      }
      adoptedPath = real(targetDir);
      const rec: AgentWorktree = { ...described, path: adoptedPath, cwd: path.join(adoptedPath, target.avail.rel), branch: target.branch, repoTop: target.avail.top, rel: target.avail.rel };
      this.linkSourceDependencies(target.avail.top, adoptedPath);
      this.write(`${adoptedPath}.json`, rec);
      targetMetaWritten = true;
      if (!samePath(adoptedPath, targetDir)) this.write(`${targetDir}.json`, rec);
      if (!samePath(poolPath, adoptedPath)) fs.rmSync(`${poolPath}.json`, { force: true });
      return rec;
    } catch (err) {
      const staleMetadataPaths: string[] = [];
      const tryRemoveSidecar = (file: string) => {
        try {
          fs.rmSync(file, { force: true });
        } catch {
          if (!staleMetadataPaths.includes(file)) staleMetadataPaths.push(file);
        }
      };
      const attachFallback = (fb: WorktreeAdoptFallback, markerDirs?: readonly string[]) => {
        let enriched: WorktreeAdoptFallback = fb;
        if (fb.unresolved === true) {
          const baseReason = fb.reason ?? 'Worktree adoption rollback identity could not be verified.';
          const res = this.writeUnresolvedMarker(markerDirs?.length ? markerDirs : [fb.path], baseReason);
          enriched = {
            ...fb,
            markerDurable: res.durable,
            markerPaths: res.markerPaths,
            ...(!res.durable
              ? {
                  markerWriteErrors: res.writeErrors,
                  reason: `${baseReason} [durable marker write failed; in-process guard active, cross-restart protection not guaranteed]`,
                }
              : {}),
          };
        }
        if (err && typeof err === 'object') {
          (err as { adoptedFallback?: WorktreeAdoptFallback }).adoptedFallback = enriched;
        }
      };
      if (branchRenamed) {
        try {
          await this.run(target.avail.top, ['branch', '-m', target.branch, wt.branch]);
          branchRenamed = false;
        } catch { /* best-effort; fallback metadata records actual HEAD branch */ }
      }
      if (moved) {
        let movedBack = false;
        try {
          try { this.unlinkSourceDependencies(target.avail.top, targetDir); } catch { /* best-effort */ }
          await this.run(target.avail.top, ['worktree', 'move', targetDir, poolPath]);
          movedBack = true;
        } catch {
          movedBack = false;
        }
        const poolHasGit = fs.existsSync(path.join(poolPath, '.git'));
        const targetHasGit = fs.existsSync(path.join(targetDir, '.git'));
        if (poolHasGit && !targetHasGit) {
          if (targetMetaWritten && !samePath(poolPath, targetDir)) {
            tryRemoveSidecar(`${targetDir}.json`);
            if (adoptedPath && !samePath(adoptedPath, targetDir) && !samePath(adoptedPath, poolPath)) {
              tryRemoveSidecar(`${adoptedPath}.json`);
            }
          }
          try { this.linkSourceDependencies(target.avail.top, poolPath); } catch { /* best-effort */ }
          const actualBranch = this.readHeadBranch(poolPath);
          if (actualBranch) {
            if (branchRenamed || actualBranch !== wt.branch || !fs.existsSync(`${poolPath}.json`)) {
              const restoredRec: AgentWorktree = { ...described, path: poolPath, cwd: path.join(poolPath, target.avail.rel), branch: actualBranch, repoTop: target.avail.top, rel: target.avail.rel };
              try { this.write(`${poolPath}.json`, restoredRec); } catch { /* best-effort */ }
            }
            attachFallback({ path: poolPath, branch: actualBranch, ...(staleMetadataPaths.length ? { staleMetadataPaths } : {}) });
          } else {
            attachFallback({
              path: poolPath,
              branch: '',
              unresolved: true,
              reason: 'Unable to verify restored worktree HEAD branch after move-back.',
              ...(staleMetadataPaths.length ? { staleMetadataPaths } : {}),
            });
          }
        } else if (targetHasGit && !poolHasGit) {
          // Move-back failed: clean up stale pool sidecar best-effort, then preserve verified metadata at the moved location.
          tryRemoveSidecar(`${poolPath}.json`);
          const fallbackPath = real(targetDir);
          try { this.linkSourceDependencies(target.avail.top, fallbackPath); } catch { /* best-effort */ }
          const actualBranch = this.readHeadBranch(fallbackPath);
          if (actualBranch) {
            const fallbackRec: AgentWorktree = { ...described, path: fallbackPath, cwd: path.join(fallbackPath, target.avail.rel), branch: actualBranch, repoTop: target.avail.top, rel: target.avail.rel };
            try {
              this.write(`${fallbackPath}.json`, fallbackRec);
              if (!samePath(fallbackPath, targetDir)) this.write(`${targetDir}.json`, fallbackRec);
            } catch { /* best-effort */ }
            attachFallback({ path: fallbackPath, branch: actualBranch, ...(staleMetadataPaths.length ? { staleMetadataPaths } : {}) });
          } else {
            attachFallback({
              path: fallbackPath,
              branch: '',
              unresolved: true,
              reason: 'Unable to verify moved worktree HEAD branch after move-back failure.',
              ...(staleMetadataPaths.length ? { staleMetadataPaths } : {}),
            });
          }
        } else {
          attachFallback({
            path: targetHasGit ? real(targetDir) : poolPath,
            branch: '',
            unresolved: true,
            reason: poolHasGit && targetHasGit
              ? 'Both pool and target worktree directories contain .git after adoption rollback.'
              : `Neither pool nor target worktree directory contains .git after adoption rollback (movedBack=${movedBack}).`,
            ...(staleMetadataPaths.length ? { staleMetadataPaths } : {}),
          }, [poolPath, targetDir, real(targetDir)]);
        }
      } else if (fs.existsSync(path.join(poolPath, '.git'))) {
        try { this.linkSourceDependencies(target.avail.top, poolPath); } catch { /* best-effort */ }
        if (branchRenamed) {
          const actualBranch = this.readHeadBranch(poolPath);
          if (actualBranch) {
            const restoredRec: AgentWorktree = { ...described, path: poolPath, cwd: path.join(poolPath, target.avail.rel), branch: actualBranch, repoTop: target.avail.top, rel: target.avail.rel };
            try { this.write(`${poolPath}.json`, restoredRec); } catch { /* best-effort */ }
            attachFallback({ path: poolPath, branch: actualBranch });
          } else {
            attachFallback({
              path: poolPath,
              branch: '',
              unresolved: true,
              reason: 'Unable to verify worktree HEAD branch after branch revert failure.',
            });
          }
        }
      } else {
        attachFallback({
          path: poolPath,
          branch: '',
          unresolved: true,
          reason: 'Prepared worktree .git missing during adoption rollback.',
        });
      }
      throw err;
    }
  }
  /** Best-effort durable pointer record at canonical `${targetDir}.json` for a pre-existing un-moved pooled worktree. */
  writeCanonicalPointer(targetDir: string, rec: AgentWorktree): void {
    const resolvedTarget = path.resolve(targetDir);
    if (!this.under(resolvedTarget)) return;
    if (fs.existsSync(path.join(resolvedTarget, '.git'))) return;
    const existing = this.read(`${resolvedTarget}.json`);
    if (existing && existing.path && !samePath(existing.path, rec.path) && fs.existsSync(path.join(existing.path, '.git'))) return;
    fs.mkdirSync(path.dirname(resolvedTarget), { recursive: true });
    this.write(`${resolvedTarget}.json`, rec);
  }
  /** Read-only helper returning the resolved git common dir for a worktree folder, or undefined if unreadable. */
  async repoCommonDir(dir: string): Promise<string | undefined> {
    try { return await this.common(dir); } catch { return undefined; }
  }
  /** Where ensure() puts (or put) this teammate's worktree, without creating anything (withdrawing a failed team move).
   * Checks durable `${dir}.json` metadata first (so canonical moved and pre-existing pooled worktrees resolve identically,
   * even after turning LATTICE_NATIVE_WORKTREE_POOL_USE OFF). */
  async locate(input: { projectRoot: string; teamKey: string; handle: string }): Promise<{ path: string; branch: string } | undefined> {
    const avail = await this.available(input.projectRoot);
    if (!avail.ok) return undefined;
    const { dir, branch } = this.place(avail.top, avail.common, input.teamKey, input.handle);
    const recorded = await this.resolveRecordedWorktree(avail, dir);
    if (recorded) return { path: recorded.path, branch: recorded.branch };
    if (!fs.existsSync(path.join(dir, '.git'))) {
      const owned = this.pool?.locateOwned?.({ projectRoot: input.projectRoot, teamKey: input.teamKey, handle: input.handle, avail });
      if (owned?.path && owned.branch) {
        const ownedPath = path.resolve(owned.path);
        if (this.under(ownedPath) && fs.existsSync(path.join(ownedPath, '.git'))) {
          const described = this.describe(ownedPath);
          if (described && described.branch === owned.branch) {
            try {
              if (samePath(await this.common(ownedPath), avail.common)) {
                return { path: described.path, branch: described.branch };
              }
            } catch { /* fall through */ }
          }
        }
      }
    }
    return { path: dir, branch };
  }
  private read(file: string): AgentWorktree | undefined {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as AgentWorktree;
      if (parsed && !parsed.id && parsed.repoTop && parsed.branch && parsed.path) {
        return { ...parsed, id: worktreeIdentity(parsed) };
      }
      return parsed;
    } catch {
      return undefined;
    }
  }
  // the durable write (lib/durable-write.ts, 2026-11-20): flushed, a refused rename tried again, no temp file left on failure
  private write(file: string, rec: AgentWorktree) { writeFileDurable(file, JSON.stringify(rec, null, 1)); }
  private async common(dir: string) { return real(path.resolve(dir, await this.text(dir, ['rev-parse', '--git-common-dir']))); }
  /** Byte-exact copy of every snapshotted file from a folder into the worktree. */
  private async copyFrom(from: string, to: string, commit: string) {
    const copied = new Set<string>();
    for (const p of await this.paths(from, commit)) {
      // Windows holds one file for two names that differ only in case, and the first of them has copied it.
      const name = process.platform === 'win32' ? p.toLowerCase() : p;
      if (copied.has(name)) continue;
      copied.add(name);
      const target = path.join(to, p);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(from, p), target, fs.constants.COPYFILE_EXCL);
    }
  }
  private async paths(cwd: string, commit: string) { return (await this.run(cwd, ['ls-tree', '-r', '-z', '--name-only', commit])).out.toString('utf8').split('\0').filter(Boolean); }
  private async blob(cwd: string, commit: string, p: string): Promise<Buffer | null> {
    const r = await this.run(cwd, ['cat-file', 'blob', `${commit}:${p}`], { ok: [128] });
    return r.code === 0 ? r.out : null;
  }

  private gitSync(dir: string, args: string[]) {
    const exe = gitExecutable();
    if (!exe) return undefined;
    const r = spawnSync(exe, args, { cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 10_000, env: this.env() });
    return r.status === 0 ? r.stdout.trim() : undefined;
  }
  /**
   * Sync check used when a managed conversation is created in a worktree: a linked worktree of that project's own
   * repository, on an agentic-os/ branch, with its Agentic OS record beside it. Git facts, not folder spelling, decide.
   */
  isAgentWorktree(cwd: string, projectRoot: string): boolean {
    try {
      const common = this.gitSync(cwd, ['rev-parse', '--git-common-dir']), gitDir = this.gitSync(cwd, ['rev-parse', '--git-dir']), theirs = this.gitSync(projectRoot, ['rev-parse', '--git-common-dir']);
      const branch = this.gitSync(cwd, ['symbolic-ref', '-q', '--short', 'HEAD']);
      if (!common || !gitDir || !theirs || !branch?.startsWith('agentic-os/')) return false;
      const mine = real(path.resolve(cwd, common)), linked = real(path.resolve(cwd, gitDir));
      return samePath(mine, real(path.resolve(projectRoot, theirs))) && !samePath(linked, mine) && !!this.describe(cwd);
    } catch { return false; }
  }
  /** The recorded worktree for a session folder (its record sits beside the worktree folder), if it is one. */
  describe(cwd: string): AgentWorktree | undefined {
    const top = this.gitSync(cwd, ['rev-parse', '--show-toplevel']);
    if (!top) return undefined;
    const rec = this.read(`${real(top)}.json`) ?? this.read(`${path.resolve(top)}.json`);
    return rec && samePath(real(rec.path), real(top)) ? rec : undefined;
  }
  /** Async read-only equivalent of `describe(cwd)` for request paths (never blocks the event loop). */
  async describeAsync(cwd: string): Promise<AgentWorktree | undefined> {
    if (!cwd || !fs.existsSync(cwd)) return undefined;
    try {
      const top = await this.text(cwd, ['rev-parse', '--show-toplevel']);
      if (!top) return undefined;
      const rec = this.read(`${real(top)}.json`) ?? this.read(`${path.resolve(top)}.json`);
      return rec && samePath(real(rec.path), real(top)) ? rec : undefined;
    } catch { return undefined; }
  }
  /** Async read-only equivalent of `isAgentWorktree(cwd, projectRoot)` for request paths. */
  async isAgentWorktreeAsync(cwd: string, projectRoot: string): Promise<boolean> {
    if (!cwd || !projectRoot || !fs.existsSync(cwd) || !fs.existsSync(projectRoot)) return false;
    try {
      const [common, gitDir, theirs, branch] = await Promise.all([
        this.text(cwd, ['rev-parse', '--git-common-dir']),
        this.text(cwd, ['rev-parse', '--git-dir']),
        this.text(projectRoot, ['rev-parse', '--git-common-dir']),
        this.text(cwd, ['symbolic-ref', '-q', '--short', 'HEAD']),
      ]);
      if (!common || !gitDir || !theirs || !branch.startsWith('agentic-os/')) return false;
      const mine = real(path.resolve(cwd, common)), linked = real(path.resolve(cwd, gitDir));
      if (!samePath(mine, real(path.resolve(projectRoot, theirs))) || samePath(linked, mine)) return false;
      return Boolean(await this.describeAsync(cwd));
    } catch { return false; }
  }
  /** Read-only lookup of a recorded, live Lattice Aspect agent worktree for `repoTop` matching `worktreeId`. */
  async findRecordedWorktreeById(repoTop: string, worktreeId: string): Promise<AgentWorktree | undefined> {
    const trimmedId = worktreeId.trim();
    if (!trimmedId) return undefined;
    const avail = await this.available(repoTop);
    if (!avail.ok) return undefined;
    const files = this.repoFolders(avail.top, avail.common).flatMap(folder => { try { return fs.readdirSync(folder).map(name => path.join(folder, name)); } catch { return []; } });
    const expectedRepoKey = canonicalRepositoryKey(avail.top);
    for (const file of files) {
      if (!file.endsWith('.json') || file.endsWith('.unresolved.json')) continue;
      const rec = this.read(file);
      if (!rec || worktreeIdentity(rec) !== trimmedId) continue;
      if (canonicalRepositoryKey(rec.repoTop) !== expectedRepoKey) continue;
      if (!fs.existsSync(path.join(rec.path, '.git'))) continue;
      if (await this.isAgentWorktreeAsync(rec.path, avail.top)) return rec;
    }
    return undefined;
  }
  /** Read-only helper returning a UTF-8 blob from a commit in this worktree's object store, or undefined if absent. */
  async readBlobText(cwd: string, commit: string, relPath: string): Promise<string | undefined> {
    const buf = await this.blob(cwd, commit, relPath);
    return buf === null ? undefined : buf.toString('utf8');
  }
  /** Read-only helper returning a zero-context unified diff for one path between two commits. */
  async diffUnifiedZero(cwd: string, fromCommit: string, toCommit: string, relPath: string): Promise<string> {
    const res = await this.run(cwd, ['diff', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', fromCommit, toCommit, '--', relPath], { ok: [1] });
    return res.out.toString('utf8');
  }
  setBase(wt: AgentWorktree, base: string) { const rec = { ...wt, id: worktreeIdentity(wt), base, baseAt: now() }; this.write(`${wt.path}.json`, rec); return rec; }

  /** The comparison base moves on refresh. Only the branch tip we actually created is disposable.
   * Check the index separately, including hidden entries. Read raw bytes without writing a scan commit. */
  async untouched(wt: AgentWorktree): Promise<boolean> {
    return this.matchesSnapshot(wt, false);
  }

  private async matchesSnapshot(wt: AgentWorktree, allowMissing: boolean): Promise<boolean> { return !!await this.snapshotFiles(wt, allowMissing); }
  /** The copy's files, each as it was just before its bytes were read, when all of it is still what we made. */
  private async snapshotFiles(wt: AgentWorktree, allowMissing: boolean, dir = wt.path): Promise<Map<string, fs.Stats> | undefined> {
    const initial = wt.initialHead ?? wt.base, found = new Map<string, fs.Stats>();
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(initial) || !wt.branch.startsWith('agentic-os/')) return undefined;
    if (await this.text(dir, ['symbolic-ref', '-q', 'HEAD'], { ok: [1] }) !== `refs/heads/${wt.branch}`
        || await this.text(dir, ['rev-parse', 'HEAD']) !== initial
        || (await this.run(dir, ['diff-index', '--cached', '--quiet', initial, '--'], { ok: [1] })).code !== 0) return undefined;
    // Include ignored and untracked files. The sole exception is the dependency link we made for our own source.
    const files: string[] = [], blobs: string[] = [], checked = new Set<string>();
    const link = path.join(dir, 'node_modules');
    const dependencies = this.isSourceCheckout(wt.repoTop) && fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()
      && samePath(real(link), real(path.join(wt.repoTop, 'node_modules')));
    const rows = (await this.run(dir, ['ls-files', '-v', '-s', '-o', '-z', ...(dependencies ? ['--exclude=/node_modules'] : [])])).out.toString('utf8').split('\0');
    for (const row of rows) {
      if (!row) continue;
      const match = /^H 100(?:644|755) ([a-f0-9]+) 0\t([^\r\n]+)$/.exec(row);
      if (!match || match[2]!.startsWith('"') || match[2]!.includes('\uFFFD')) return undefined;
      const file = path.join(dir, match[2]!);
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat && allowMissing) continue;
      if (!stat?.isFile() || stat.nlink !== 1) return undefined;
      const parent = path.dirname(file);
      if (!checked.has(parent)) {
        if (!samePath(fs.realpathSync.native(parent), parent)) return undefined;
        checked.add(parent);
      }
      found.set(match[2]!, stat);
      files.push(match[2]!);
      blobs.push(match[1]!);
    }
    if (!files.length) return found;
    const hashes = (await this.text(dir, ['hash-object', '--no-filters', '--stdin-paths'], { input: files.join('\n') + '\n' })).split(/\r?\n/);
    return hashes.length === blobs.length && blobs.every((id, i) => hashes[i] === id) ? found : undefined;
  }

  /**
   * Deletes a copy's own files and nothing else (2026-12-22, after a review: an ignored file written just after the check
   * went with the folder, because Git's removal passes over ignored files). The folder is first moved aside. Windows
   * refuses that while a program works in it or has a file in it open, and one that comes back to the old place finds no
   * folder there. Then it is checked again where nobody else writes, and only the files checked are deleted, one by one.
   * Anything else keeps the copy, which goes back to its place. Answers with why it was kept, or nothing when it is gone.
   */
  private async clearCopy(wt: AgentWorktree, dir: string, allowMissing: boolean): Promise<string | undefined> {
    const aside = asideOf(dir), inUse = (e: unknown) => ['EBUSY', 'EPERM', 'EACCES'].includes((e as NodeJS.ErrnoException).code ?? '');
    // a scanner, or a program that is just closing, may hold a file for a moment; longer than a second is someone using it
    const patient = async (fn: () => Promise<void>) => { for (let i = 0; ; i++) try { return await fn(); } catch (e) { if (i >= 10 || !inUse(e)) throw e; await new Promise((r) => setTimeout(r, 100)); } };
    if (fs.lstatSync(aside, { throwIfNoEntry: false })) return `An earlier removal of this copy was cut short. Check the files in ${aside} first.`;
    if (fs.existsSync(path.join(await this.text(dir, ['rev-parse', '--absolute-git-dir']), 'locked'))) return 'This copy is locked in Git, so it was kept.';
    try { await patient(() => fs.promises.rename(dir, aside)); }
    catch (e) { return inUse(e) ? 'A program is using this copy, so it was kept.' : `This copy can’t be moved, so it was kept (${(e as Error).message}).`; }
    let why = 'Something changed in this copy while it was being removed. Its files and branch were kept.';
    try {
      const files = await this.snapshotFiles(wt, allowMissing, aside), name = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p), ours = new Set([...(files?.keys() ?? [])].map(name)), folders: string[] = [];
      const onlyOurs = async (rel: string): Promise<boolean> => {
        for (const e of await fs.promises.readdir(path.join(aside, rel), { withFileTypes: true })) {
          const at = rel ? `${rel}/${e.name}` : e.name;
          if (e.isDirectory()) { if (!await onlyOurs(at)) return false; folders.push(at); } else if (at !== '.git' && !ours.has(name(at))) return false;
        }
        return true;
      };
      if (files && await onlyOurs('')) {
        const list = [...files], one = async ([file, was]: [string, fs.Stats]) => {
          const full = path.join(aside, file), is = await fs.promises.lstat(full);
          if (is.ino !== was.ino || is.size !== was.size || is.mtimeMs !== was.mtimeMs) throw Error('changed');
          await patient(() => fs.promises.unlink(full));
        };
        for (let i = 0; i < list.length; i += 32) for (const r of await Promise.allSettled(list.slice(i, i + 32).map(one))) if (r.status === 'rejected') throw r.reason;
        for (const f of folders) await patient(() => fs.promises.rmdir(path.join(aside, f))); // only ever an empty one
        if ((await fs.promises.readdir(aside)).join() === '.git') { await patient(() => fs.promises.unlink(path.join(aside, '.git'))); await patient(() => fs.promises.rmdir(aside)); return undefined; }
      }
    } catch (e) { why = `This copy could not be removed completely, so what is left of it was kept (${(e as Error).message}).`; }
    try { fs.renameSync(aside, dir); this.linkSourceDependencies(wt.repoTop, dir); } catch { why = `${why} Look for them in ${aside}.`; }
    return why;
  }

  /** The app ended while this copy was being removed, so it still waits beside its place (discard finishes it or puts it back). */
  halfRemoved(dir: string): boolean { return !fs.lstatSync(dir, { throwIfNoEntry: false }) && !!fs.lstatSync(asideOf(dir), { throwIfNoEntry: false }); }

  /** A late commit can survive removal of its folder. Keep the recovery record if we cannot account for its branch. */
  async missingBranchSafe(rec: { path: string; branch: string }): Promise<boolean> {
    try {
      const file = `${rec.path}.json`;
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat) return true;
      if (!stat.isFile() || !samePath(real(file), file)) return false;
      const wt = this.read(file);
      if (!wt || !samePath(wt.path, rec.path) || wt.branch !== rec.branch || !wt.branch.startsWith('agentic-os/')) return false;
      const repo = await this.available(wt.repoTop);
      if (!repo.ok || !this.repoFolders(repo.top, repo.common).some(folder => samePath(folder, path.dirname(rec.path)))) return false;
      const tip = await this.text(repo.top, ['for-each-ref', '--format=%(objectname)', `refs/heads/${rec.branch}`]);
      return !tip || tip === (wt.initialHead ?? wt.base);
    } catch { return false; }
  }

  /**
   * Withdraws a worktree prepared for a project change that did not complete (2026-10-10). Only a worktree under this
   * service's root whose files still equal the snapshot it started from is removed (with its branch and record), so no
   * agent's work is ever deleted; anything else is kept and reported.
   */
  async discard(rec: { path: string; branch: string }): Promise<{ outcome: 'removed' | 'kept' | 'missing'; detail?: string }> {
    const dir = path.resolve(rec.path);
    if (!this.under(dir)) return { outcome: 'kept', detail: 'Not an agent worktree folder of this service.' };
    const unresolvedMarker = this.readUnresolvedMarker(dir);
    if (unresolvedMarker) {
      return {
        outcome: 'kept',
        detail: unresolvedMarker.inMemoryOnly
          ? 'Worktree has an in-process unresolved pool adoption rollback guard (durable marker write failed); it was left in place.'
          : 'Worktree has an unresolved pool adoption rollback marker; it was left in place.',
      };
    }
    // the app ended in the middle of an earlier removal: the copy goes back to its place, and is checked like any other
    const resumed = this.halfRemoved(dir);
    if (resumed) try { fs.renameSync(asideOf(dir), dir); } catch { return { outcome: 'kept', detail: `An earlier removal of this copy was cut short. Its files are in ${asideOf(dir)}, which can’t be moved now.` }; }
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })) {
      if (!await this.missingBranchSafe(rec)) return { outcome: 'kept', detail: 'Check the saved branch for work before clearing this record.' };
      fs.rmSync(`${dir}.json`, { force: true });
      try { await this.pool?.onWorktreeDiscarded?.(rec); } catch { /* best-effort */ }
      return { outcome: 'missing' };
    }
    const wt = await this.describeAsync(dir);
    if (!wt || !samePath(wt.path, dir) || !samePath(real(dir), dir) || wt.branch !== rec.branch
        || !fs.lstatSync(`${dir}.json`).isFile() || !await this.isAgentWorktreeAsync(dir, wt.repoTop)) {
      return { outcome: 'kept', detail: 'The folder or branch doesn’t match its record. Check the working copy before removing it.' };
    }
    if (!(resumed ? await this.matchesSnapshot(wt, true) : await this.untouched(wt))) return { outcome: 'kept', detail: 'This copy may contain uncommitted changes or a new commit. Its files and branch were kept.' };
    this.unlinkSourceDependencies(wt.repoTop, dir);
    const kept = await this.clearCopy(wt, dir, resumed);
    if (kept) return { outcome: 'kept', detail: kept };
    if (fs.lstatSync(dir, { throwIfNoEntry: false })) return { outcome: 'kept', detail: `Something was written to ${dir} while this copy was being removed. It was kept, with the branch.` };
    await this.run(wt.repoTop, ['worktree', 'remove', dir]); // the folder is gone, so Git only forgets it
    // A concurrent commit must survive even if it lands between inspection and removal.
    try { await this.run(wt.repoTop, ['update-ref', '-d', `refs/heads/${rec.branch}`, wt.initialHead ?? wt.base]); }
    catch { return { outcome: 'kept', detail: 'The folder is gone. Check the saved branch for new commits.' }; }
    fs.rmSync(`${dir}.json`, { force: true });
    try { await this.pool?.onWorktreeDiscarded?.(rec); } catch { /* best-effort */ }
    return { outcome: 'removed' };
  }

  /** The worktree's own changes since its base, as file list and a bounded unified diff. Read-only for the project. */
  async changes(wt: AgentWorktree): Promise<WorktreeChanges> {
    const snap = await this.snapshot(wt.path, `Lattice Aspect scan of @${path.basename(wt.path)}`, { agent: true });
    const status = (await this.run(wt.path, ['diff-tree', '-r', '-z', '--no-renames', '--name-status', wt.base, snap.commit])).out.toString('utf8').split('\0').filter(Boolean);
    const files: WorktreeChange[] = [];
    for (let i = 0; i + 1 < status.length; i += 2) files.push({ path: status[i + 1]!, status: status[i] === 'A' ? 'added' : status[i] === 'D' ? 'deleted' : 'modified' });
    if (files.length) {
      const numstat = (await this.run(wt.path, ['diff', '--numstat', '-z', '--no-renames', wt.base, snap.commit])).out.toString('utf8').split('\0').filter(Boolean);
      for (const row of numstat) { const m = /^(-|\d+)\t(-|\d+)\t(.+)$/s.exec(row); const f = m && files.find((x) => x.path === m[3]); if (f) { if (m[1] === '-') f.binary = true; else { f.adds = Number(m[1]); f.dels = Number(m[2]); } } }
    }
    const full = files.length ? (await this.run(wt.path, ['diff', '--no-color', '--no-renames', '--no-ext-diff', '--no-textconv', '-U3', wt.base, snap.commit])).out.toString('utf8') : '';
    return { files, diff: full.slice(0, DIFF_CHARS), truncated: full.length > DIFF_CHARS, at: now(), snapshot: snap.commit };
  }

  /** Three-way, per file, raw bytes: ours (where the result goes), base (common start), theirs (the other side). */
  private async merge3(ours: Buffer | null, base: Buffer | null, theirs: Buffer | null, labels: [string, string, string]): Promise<{ result: Buffer | null; outcome: MergeOutcome; detail?: string; conflicted?: Buffer }> {
    if (same(ours, theirs)) return { result: ours, outcome: 'unchanged' };
    if (same(ours, base)) return { result: theirs, outcome: 'applied' };
    if (same(theirs, base)) return { result: ours, outcome: 'unchanged' };
    if (ours === null) return { result: null, outcome: 'conflict', detail: `${labels[0]} deleted this file; ${labels[2]} changed it.` };
    if (theirs === null) return { result: null, outcome: 'conflict', detail: `${labels[2]} deleted this file; ${labels[0]} changed it.` };
    if (base === null) return { result: null, outcome: 'conflict', detail: `Both sides created this file with different contents.` };
    if (binary(ours) || binary(base) || binary(theirs)) return { result: null, outcome: 'conflict', detail: 'Binary file changed on both sides.' };
    fs.mkdirSync(this.tmp, { recursive: true });
    const id = randomUUID(), files = ['ours', 'base', 'theirs'].map((n) => path.join(this.tmp, `${id}.${n}`));
    try {
      [ours, base, theirs].forEach((b, i) => fs.writeFileSync(files[i]!, b));
      const r = await this.run(this.tmp, ['merge-file', '-p', '-L', labels[0], '-L', labels[1], '-L', labels[2], ...files], { ok: Array.from({ length: 127 }, (_, i) => i + 1) });
      return r.code === 0 ? { result: r.out, outcome: 'merged' } : { result: null, outcome: 'conflict', detail: `${r.code} overlapping change${r.code === 1 ? '' : 's'}: both sides changed the same lines.`, conflicted: r.out };
    } finally { for (const f of files) fs.rmSync(f, { force: true }); }
  }
  /** A file in a worktree or the owner's project: the durable write, with the temporary file named so that one a crash
   * leaves says who left it. A rename an indexer or antivirus refuses for a moment is tried again (2026-11-20). */
  private writeAtomic(file: string, data: Buffer | null) {
    if (data === null) { fs.rmSync(file, { force: true }); return; }
    writeFileDurable(file, data, { tempName: (f) => `${f}.agentic-os-${randomUUID().slice(0, 8)}.tmp` });
  }
  private readOrNull(file: string): Buffer | null { try { return fs.statSync(file).isFile() ? fs.readFileSync(file) : null; } catch { return null; } }

  private async blobById(cwd: string, oid: string): Promise<Buffer> { return (await this.run(cwd, ['cat-file', 'blob', oid])).out; }
  private async hunksOf(cwd: string, base: string, after: string) {
    return parseHunks((await this.run(cwd, ['diff', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', base, after])).out.toString('latin1'));
  }

  /**
   * Every change in the worktree since its base, for an integration manifest (2026-10-10): renames detected, git blob
   * ids for the content on both sides, binary files and line counts, and the changes that can never be integrated
   * (links and anything reached through one, submodules, hard links, unsafe or protected paths, paths outside the
   * project folder). Read-only for the project.
   */
  async scan(wt: AgentWorktree, limit = 500): Promise<WorktreeScan> {
    const snap = await this.snapshot(wt.path, `Lattice Aspect scan of @${path.basename(wt.path)}`, { agent: true }), at = now();
    const raw = (await this.run(wt.path, ['diff-tree', '-r', '-z', '-M', '--no-abbrev', wt.base, snap.commit])).out.toString('utf8').split('\0');
    const entries: ScanEntry[] = [], zero = /^0+$/;
    for (let i = 0; i < raw.length;) {
      const meta = raw[i++]; if (!meta) continue;
      const m = /^:(\d{6}) (\d{6}) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) ([A-Z])\d*$/.exec(meta);
      if (!m) break;
      const code = m[5]!, a = raw[i++]!, b = code === 'R' || code === 'C' ? raw[i++]! : undefined;
      const base = zero.test(m[3]!) ? null : m[3]!, after = zero.test(m[4]!) ? null : m[4]!;
      const kind: ScanEntry['kind'] = [m[1], m[2]].includes('120000') ? 'link' : [m[1], m[2]].includes('160000') ? 'submodule' : 'text';
      if (code === 'R') entries.push({ path: b!, from: a, status: 'renamed', kind, base, after });
      else if (code === 'C') entries.push({ path: b!, status: 'added', kind, base: null, after });
      else entries.push({ path: a, status: code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified', kind, base: code === 'A' ? null : base, after: code === 'D' ? null : after });
    }
    if (entries.length) {
      const ns = (await this.run(wt.path, ['diff', '--numstat', '-z', '-M', wt.base, snap.commit])).out.toString('utf8').split('\0');
      for (let i = 0; i < ns.length;) {
        const row = ns[i++]; if (!row) continue;
        const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(row); if (!m) continue;
        let p = m[3]!; if (p === '') { i++; p = ns[i++] ?? ''; }
        const e = entries.find(x => x.path === p); if (!e) continue;
        if (m[1] === '-') { if (e.kind === 'text') e.kind = 'binary'; } else { e.adds = Number(m[1]); e.dels = Number(m[2]); }
      }
    }
    // What the snapshot could not copy: never integrated, always shown. A file replaced by a link reads as deleted above.
    for (const s of snap.skipped) {
      const hit = entries.find(e => e.path === s.path);
      const kind: ScanEntry['kind'] = s.kind === 'submodule' ? 'submodule' : s.kind === 'other' ? 'other' : 'link';
      if (hit) { hit.kind = kind; continue; }
      if (!entries.some(e => e.path.startsWith(`${s.path}/`))) entries.push({ path: s.path, status: 'added', kind, base: null, after: null });
    }
    const relRoot = wt.rel ? wt.rel.replace(/\\/g, '/').replace(/\/+$/, '') : '';
    for (const e of entries) {
      const issue = [e.path, ...(e.from ? [e.from] : [])].map(p => unsafePath(p, relRoot)).find(Boolean);
      if (e.kind === 'link') e.unsafe = 'A link (or a file reached through one): its content can be outside the worktree, so it is never integrated.';
      else if (e.kind === 'submodule') e.unsafe = 'A nested repository is never integrated by Lattice Aspect.';
      else if (e.kind === 'other') e.unsafe = snap.skipped.find(s => s.path === e.path)?.kind === 'hardlink' ? 'A hard-linked file can carry another file\'s bytes, so it is never integrated.' : 'Not a regular file; it is never integrated.';
      else if (issue) e.unsafe = issue;
      if (!e.unsafe && e.from && e.from.toLowerCase() === e.path.toLowerCase()) e.unsafe = 'A rename that only changes letter case cannot be integrated safely on Windows. Rename it in the project yourself.';
      // Where it would land in the project now (checked again just before any write).
      if (!e.unsafe) { const issue = this.destinationIssue(wt.repoTop, e.path) ?? (e.from ? this.destinationIssue(wt.repoTop, e.from) : undefined); if (issue) e.unsafe = issue; }
    }
    entries.sort((x, y) => x.path.localeCompare(y.path));
    return { entries: entries.slice(0, limit), snapshot: snap.commit, base: wt.base, at, truncated: entries.length > limit };
  }

  /** Per change: whether the project's file differs from the worktree's starting point (integration then merges three ways). */
  async projectChanged(wt: AgentWorktree, entries: ScanEntry[]): Promise<Record<string, boolean>> {
    const out: Record<string, boolean> = {};
    for (const e of entries.slice(0, 300)) {
      if (e.unsafe || (e.kind !== 'text' && e.kind !== 'binary')) continue;
      const cur = this.readOrNull(path.join(wt.repoTop, e.from ?? e.path)), base = e.base ? await this.blobById(wt.path, e.base) : null;
      out[e.path] = !same(cur, base) || (e.status === 'renamed' && this.readOrNull(path.join(wt.repoTop, e.path)) !== null);
    }
    return out;
  }

  /** One change for review: its hunks (each selectable when the hunks verifiably rebuild the teammate's file). */
  async fileDiff(wt: AgentWorktree, e: Pick<ScanEntry, 'path' | 'from' | 'status' | 'kind' | 'base' | 'after'>, maxLines = 4000): Promise<FileDiff> {
    const head = {
      path: e.path,
      ...(e.from ? { from: e.from } : {}),
      status: e.status,
      kind: e.kind,
      base: e.base,
      after: e.after,
      afterBlobSha: e.after,
      baseRef: wt.base,
      repositoryKey: canonicalRepositoryKey(wt.repoTop),
      worktreeId: worktreeIdentity(wt),
    };
    if (e.kind !== 'text' && e.kind !== 'binary') return { ...head, hunks: [], selectable: false, truncated: false, note: 'This entry is never integrated, so its content is not shown.' };
    if (looksLikeSecretPath(e.path)) return { ...head, hunks: [], selectable: false, truncated: false, note: 'This looks like a credentials file; its content is not shown.' };
    if ([e.path, e.from].some(p => p && this.sourcePrivatePaths(wt.repoTop).some(root => isInside(root, path.join(wt.repoTop, p))))) return { ...head, hunks: [], selectable: false, truncated: false, note: 'Lattice Aspect’s private data is protected.' };
    const base = e.base ? await this.blobById(wt.path, e.base) : Buffer.alloc(0), after = e.after ? await this.blobById(wt.path, e.after) : Buffer.alloc(0);
    const afterSnapshotSha = e.after ? sha(after) : undefined;
    const headWithSnapshot = { ...head, ...(afterSnapshotSha ? { afterSnapshotSha } : {}) };
    const sizes = { ...(e.base ? { base: base.length } : {}), ...(e.after ? { after: after.length } : {}) };
    if (e.kind === 'binary' || binary(base) || binary(after)) return { ...headWithSnapshot, kind: 'binary', hunks: [], selectable: false, truncated: false, sizes, note: 'Binary file: it can be included or excluded as a whole.' };
    let hunks: Hunk[];
    if (e.base && e.after) hunks = await this.hunksOf(wt.path, e.base, e.after);
    else {
      const lines = (b: Buffer) => { const s = b.toString('latin1'); if (!s) return [] as string[]; const parts = s.split('\n'); if (parts[parts.length - 1] === '') parts.pop(); return parts; };
      const gone = lines(base), born = lines(after);
      hunks = [{ id: 'h1-whole', oldStart: gone.length ? 1 : 0, oldLines: gone.length, newStart: born.length ? 1 : 0, newLines: born.length, removed: gone, added: born, oldNoEol: !!base.length && base[base.length - 1] !== 10, newNoEol: !!after.length && after[after.length - 1] !== 10 }];
    }
    const utf8 = (s: string) => Buffer.from(s, 'latin1').toString('utf8');
    let shown = 0, truncated = false;
    const out: FileDiff['hunks'] = [];
    for (const h of hunks) {
      if (shown >= maxLines) { truncated = true; break; }
      const ctx = e.base && e.after ? hunkContext(base, h) : { before: [], after: [] };
      const lines = [...h.removed.map(s => ({ t: '-' as const, s: utf8(s) })), ...h.added.map(s => ({ t: '+' as const, s: utf8(s) }))];
      shown += lines.length;
      out.push({ id: h.id, header: `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`, before: ctx.before, lines: lines.slice(0, Math.max(0, maxLines - (shown - lines.length))), after: ctx.after });
      if (shown > maxLines) truncated = true;
    }
    const selectable = !truncated && e.status === 'modified' && hunks.length > 1 && verifiedHunks(base, after, hunks);
    return { ...headWithSnapshot, hunks: out, selectable, truncated, sizes, ...(truncated ? { note: `Only the first ${maxLines.toLocaleString()} changed lines are shown; this file can be included or excluded as a whole.` } : e.status === 'modified' && hunks.length > 1 && !selectable ? { note: 'Hunk selection is not available for this file; include or exclude it as a whole.' } : {}) };
  }

  /**
   * Why writing this repo-relative path into the project would be unsafe: a link on the way (the write would land
   * elsewhere), a name that differs only in letter case from an existing one, or a link, folder or hard-linked file at
   * the target. Missing folders are fine: they are created inside the project.
   */
  destinationIssue(top: string, rel: string): string | undefined {
    if (this.sourcePrivatePaths(top).some(root => isInside(root, path.join(top, rel)))) return 'This path belongs to Lattice Aspect’s private data.';
    const parts = rel.split('/');
    let cur = top;
    for (let i = 0; i < parts.length; i++) {
      let names: string[];
      try { names = fs.readdirSync(cur); } catch { return undefined; }
      const want = parts[i]!, exact = names.includes(want), other = exact ? undefined : names.find(n => n.toLowerCase() === want.toLowerCase());
      if (other) return `The project already has "${parts.slice(0, i).concat(other).join('/')}", which differs only in letter case.`;
      if (!exact) return undefined;
      const next = path.join(cur, want);
      let st: fs.Stats;
      try { st = fs.lstatSync(next); } catch { return undefined; }
      const at = parts.slice(0, i + 1).join('/');
      if (st.isSymbolicLink()) return `"${at}" in the project is a link; writing through it could change files outside the project.`;
      if (i < parts.length - 1 && !st.isDirectory()) return `"${at}" is a file in the project, not a folder.`;
      if (i === parts.length - 1 && !st.isFile()) return 'The project has a folder or special file at this path.';
      if (i === parts.length - 1 && st.nlink > 1) return 'The project file is hard-linked; writing it would change another file too.';
      cur = next;
    }
    return undefined;
  }

  /**
   * Integrates exactly the selected changes into the project folder (2026-10-10). Every selected file must still have
   * the content it was approved at (else nothing is written: 'stale'), must be safe at its destination, and is merged
   * three-way with the project's current bytes (the user's uncommitted work is kept); a conflict without a decision
   * writes nothing. Files that are not selected stay in the worktree untouched. The worktree's base then moves forward
   * for the integrated files only, so excluded changes (and unselected hunks) remain pending there.
   */
  async integrateSelected(wt: AgentWorktree, handle: string, sel: Selection): Promise<SelectiveResult> {
    const at = now();
    if (!sel.files.length) return { state: 'nothing', files: [], at };
    const scan = await this.scan(wt);
    type Step = MergeFile & { target: string; before: string | null; write?: Buffer | null; base?: { path: string; oid: string | null }[]; from?: string; fromBase?: string | null; hunks?: string };
    const steps: Step[] = [], stale: MergeFile[] = [];
    const labels: [string, string, string] = ['project', 'base', `@${handle}`];
    for (const s of sel.files) {
      const e = scan.entries.find(x => x.path === s.path);
      if (!e || (e.after ?? null) !== (s.after ?? null)) { stale.push({ path: s.path, status: 'modified', outcome: 'conflict', detail: e ? 'Changed in the worktree after it was reviewed.' : 'No longer changed in the worktree.' }); continue; }
      if (e.unsafe) throw coded(`${e.path}: ${e.unsafe}`, 'FORBIDDEN');
      for (const p of [e.path, ...(e.from ? [e.from] : [])]) { const issue = this.destinationIssue(wt.repoTop, p); if (issue) throw coded(`${p}: ${issue} Nothing was integrated.`, 'FORBIDDEN'); }
      const base = e.base ? await this.blobById(wt.path, e.base) : null;
      let theirs = e.after ? await this.blobById(wt.path, e.after) : null, theirsOid = e.after, hunks: string | undefined;
      if (s.hunks && e.status === 'modified' && base && theirs && e.base && e.after) {
        const all = await this.hunksOf(wt.path, e.base, e.after);
        if (!verifiedHunks(base, theirs, all) || s.hunks.some(id => !all.some(h => h.id === id))) { stale.push({ path: e.path, status: 'modified', outcome: 'conflict', detail: 'Its hunks changed after they were chosen.' }); continue; }
        if (s.hunks.length < all.length) {
          theirs = applyHunks(base, all, new Set(s.hunks));
          theirsOid = (await this.text(wt.path, ['hash-object', '-w', '--no-filters', '--stdin'], { input: theirs })).trim();
          hunks = `${s.hunks.length} of ${all.length} hunks`;
        }
      }
      const status: ChangeStatus = e.status === 'renamed' ? 'added' : e.status;
      const target = path.join(wt.repoTop, e.path), ours = this.readOrNull(target);
      // A rename writes its new path as a new file and removes the old one only while it still holds the base bytes.
      const m = await this.merge3(ours, e.status === 'renamed' ? null : base, theirs, labels);
      const dropOld = e.status === 'renamed' ? await this.merge3(this.readOrNull(path.join(wt.repoTop, e.from!)), base, null, labels) : undefined;
      const conflict = m.outcome === 'conflict' || dropOld?.outcome === 'conflict';
      const detail = [m.detail, dropOld?.detail && `${e.from}: ${dropOld.detail}`].filter(Boolean).join(' ') || undefined;
      const baseUpdate = [{ path: e.path, oid: theirsOid }, ...(e.from ? [{ path: e.from, oid: null }] : [])];
      const step = (outcome: MergeOutcome, write?: Buffer | null): Step => ({ path: e.path, status, outcome, ...(detail ? { detail } : {}), target, before: ours === null ? null : sha(ours), ...(write !== undefined ? { write } : {}), base: baseUpdate, ...(e.from ? { from: e.from, fromBase: base === null ? null : sha(base) } : {}), ...(hunks ? { hunks } : {}) });
      if (conflict) steps.push(s.decision === 'project' ? step('kept-project') : s.decision === 'agent' ? step('took-agent', theirs) : step('conflict'));
      else steps.push(step(m.outcome, m.outcome === 'unchanged' ? undefined : m.result));
    }
    if (stale.length) return { state: 'stale', files: stale, at };
    const files = steps.map(({ path: p, status, outcome, detail, from, hunks }) => ({ path: p, status, outcome, ...(detail ? { detail } : {}), ...(from ? { detail: `${detail ? `${detail} ` : ''}Renamed from ${from}.` } : {}), ...(hunks ? { hunks } : {}) })) as Array<MergeFile & { hunks?: string }>;
    if (steps.some(x => x.outcome === 'conflict')) return { state: 'conflict', files, at };
    // The renamed-away originals are removed only if the project still holds exactly the base bytes there.
    const removals = steps.filter(x => x.from && x.outcome !== 'kept-project').map(x => ({ target: path.join(wt.repoTop, x.from!), base: x.fromBase ?? null }));
    // Nothing changed underneath since the merge was computed (another writer, or the user's editor), or nothing is written.
    for (const x of steps) { const cur = this.readOrNull(x.target); if ((cur === null ? null : sha(cur)) !== x.before) return { state: 'conflict', files: files.map(f => f.path === x.path ? { ...f, outcome: 'conflict' as const, detail: 'The project file changed while it was being integrated. Try again.' } : f), at }; }
    const applied: NonNullable<SelectiveResult['applied']> = [];
    // Not one transaction: files are written one after another (each one whole, or not at all). A write that still fails
    // after its retries stops the loop before anything else is written, the base is not moved, and the caller is told
    // which files reached the project and which did not (2026-11-20). Integrating again merges each file afresh with the
    // project's bytes as they then are, so a file written whole from the teammate's reads as unchanged.
    const names = (list: Step[]) => list.length ? `${list.slice(0, 3).map(s => s.path).join(', ')}${list.length > 3 ? ` and ${list.length - 3} more` : ''}` : 'none';
    for (const [i, x] of steps.entries()) {
      if (x.write !== undefined) {
        try { this.writeAtomic(x.target, x.write); }
        catch (err) {
          const writes = (list: Step[]) => list.filter(s => s.write !== undefined), done = writes(steps.slice(0, i)), left = writes(steps.slice(i)), total = done.length + left.length;
          throw coded(`Stopped partway: ${done.length} of ${total} file${total === 1 ? ' was' : 's were'} written into the project (${names(done)}); ${left.length} ${left.length === 1 ? 'was' : 'were'} not (${names(left)}). Writing ${x.path} failed: ${(err as Error).message}. Integrate again to finish.`, 'UNAVAILABLE');
        }
      }
      const after = this.readOrNull(x.target);
      applied.push({ path: x.path, ...(x.from ? { from: x.from } : {}), before: x.before, after: after === null ? null : sha(after), ...(x.hunks ? { hunks: x.hunks, nextBase: x.base?.[0]?.oid ?? null } : {}) });
    }
    for (const r of removals) { const cur = this.readOrNull(r.target); if (cur !== null && sha(cur) === r.base) fs.rmSync(r.target, { force: true }); }
    const previousFileSnapshots: Record<string, string | null> = {};
    for (const x of steps) {
      const wtBytes = this.readOrNull(path.join(wt.path, x.path));
      previousFileSnapshots[x.path] = wtBytes === null ? null : sha(wtBytes);
    }
    const next = await this.advanceBase(wt, steps.flatMap(x => x.base ?? []), `Lattice Aspect: integrated ${steps.length} file${steps.length === 1 ? '' : 's'} from @${handle}`);
    const nextWt = this.setBase(wt, next);
    await this.emitRevisionMoved({ worktree: nextWt, worktreeId: worktreeIdentity(nextWt), previousBase: wt.base, nextBase: next, changedFiles: files.map(f => ({ path: f.path, status: f.status })), previousFileSnapshots, reason: 'integrate', projectRel: wt.rel, repositoryRoot: wt.repoTop });
    return { state: 'integrated', files, snapshot: scan.snapshot, at, worktree: nextWt, applied };
  }

  /**
   * Several agents' worktree changes merged together, in order, onto one starting point, in memory: nothing is written
   * (the Swarm redesign, 2026-12-09, "Put into main" and "Open a pull request"). `onto` is the project folder as it is now
   * (each file's current bytes; a dry run of integrateSelected for every agent in turn) or a commit (a branch tip, for a
   * pull request). Each file is merged three ways as integrateSelected merges it: the starting point's bytes (after the
   * agents before it), the worktree's base, the worktree's file. A file two agents changed in the same lines is a conflict,
   * named with both. Changes that are never integrated (links, submodules, unsafe paths) are listed as left out.
   */
  async combine(parts: ReadonlyArray<{ wt: AgentWorktree; handle: string }>, onto: { kind: 'folder' } | { kind: 'ref'; top: string; commit: string }): Promise<CombineResult> {
    const contents = new Map<string, Buffer | null>(), touchedBy = new Map<string, string[]>();
    const files: CombineResult['files'] = [], conflicts: CombineResult['conflicts'] = [], leftOut: CombineResult['leftOut'] = [];
    const current = async (wt: AgentWorktree, p: string): Promise<Buffer | null> => {
      if (contents.has(p)) return contents.get(p)!;
      return onto.kind === 'folder' ? this.readOrNull(path.join(wt.repoTop, p)) : this.blob(onto.top, onto.commit, p);
    };
    for (const { wt, handle } of parts) {
      const scan = await this.scan(wt);
      if (scan.truncated) leftOut.push({ path: '', who: handle, why: `More than ${scan.entries.length} changes: only the first ${scan.entries.length} were looked at.` });
      for (const e of scan.entries) {
        if (e.unsafe) { leftOut.push({ path: e.path, who: handle, why: e.unsafe }); continue; }
        const base = e.base ? await this.blobById(wt.path, e.base) : null, theirs = e.after ? await this.blobById(wt.path, e.after) : null;
        const labels: [string, string, string] = [onto.kind === 'folder' ? 'project' : 'branch', 'base', `@${handle}`];
        const targets: Array<{ p: string; base: Buffer | null; theirs: Buffer | null }> = e.status === 'renamed'
          ? [{ p: e.path, base: null, theirs }, { p: e.from!, base, theirs: null }]
          : [{ p: e.path, base, theirs }];
        for (const t of targets) {
          // read from the project folder only where writing there would be safe, checked again now (Nebula, 2026-12-10)
          if (onto.kind === 'folder') { const issue = this.destinationIssue(wt.repoTop, t.p); if (issue) { leftOut.push({ path: t.p, who: handle, why: issue }); continue; } }
          const ours = await current(wt, t.p);
          const m = await this.merge3(ours, t.base, t.theirs, labels);
          const others = touchedBy.get(t.p) ?? [];
          if (m.outcome === 'conflict') { conflicts.push({ path: t.p, who: handle, with: others, detail: m.detail ?? 'Both sides changed the same lines.' }); continue; }
          if (m.outcome !== 'unchanged') contents.set(t.p, m.result);
          touchedBy.set(t.p, [...others, handle]);
          files.push({ path: t.p, who: handle, status: e.status === 'renamed' ? (t.p === e.path ? 'added' : 'deleted') : e.status, outcome: m.outcome, ...(e.adds !== undefined ? { adds: e.adds } : {}), ...(e.dels !== undefined ? { dels: e.dels } : {}) });
        }
      }
    }
    return { files, conflicts, leftOut, contents };
  }

  /**
   * A commit holding a combine's merged files on top of `tip`, built in a temporary index from the commit's tree: the
   * project's working tree, its index, HEAD and its branches are never touched (2026-12-09, a pull request's commit).
   */
  async commitCombined(top: string, tip: string, contents: ReadonlyMap<string, Buffer | null>, message: string): Promise<string> {
    fs.mkdirSync(this.tmp, { recursive: true });
    const index = path.join(this.tmp, `${randomUUID()}.index`), env = { GIT_INDEX_FILE: index };
    try {
      await this.run(top, ['read-tree', tip], { env });
      const modes = new Map<string, string>();
      for (const line of (await this.run(top, ['ls-files', '-s', '-z'], { env })).out.toString('utf8').split('\0').filter(Boolean)) { const m = /^(\d{6}) [0-9a-f]+ \d\t(.+)$/s.exec(line); if (m) modes.set(m[2]!, m[1]!); }
      const nil = '0'.repeat(tip.length);
      let input = '';
      for (const [p, bytes] of contents) {
        if (bytes === null) { input += `0 ${nil}\t${p}\0`; continue; }
        const oid = (await this.text(top, ['hash-object', '-w', '--no-filters', '--stdin'], { input: bytes })).trim();
        input += `${modes.get(p) === '100755' ? '100755' : '100644'} ${oid}\t${p}\0`;
      }
      if (input) await this.run(top, ['update-index', '-z', '--index-info'], { env, input });
      const tree = await this.text(top, ['write-tree'], { env });
      // The person's own name on the commit when the project has one set (a pull request goes out under it); else the app's.
      const who = async (key: string) => (await this.run(top, ['config', '--get', key], { ok: [1] })).out.toString('utf8').trim();
      const name = await who('user.name'), email = await who('user.email');
      const author: Record<string, string> = name && email ? { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email } : {};
      return await this.text(top, ['commit-tree', tree, '-p', tip, '-m', message], { env: author });
    } finally { fs.rmSync(index, { force: true }); }
  }

  /** The commit a branch or ref names in the project's repository, or undefined. Read-only. */
  async resolveCommit(top: string, ref: string): Promise<string | undefined> {
    const r = await this.run(top, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { ok: [1, 128] });
    const out = r.out.toString('utf8').trim();
    return r.code === 0 && out ? out : undefined;
  }

  /** A new base commit: the old base with these paths set to the given blobs (null removes), built in a temporary index. */
  private async advanceBase(wt: AgentWorktree, updates: Array<{ path: string; oid: string | null }>, message: string): Promise<string> {
    fs.mkdirSync(this.tmp, { recursive: true });
    const index = path.join(this.tmp, `${randomUUID()}.index`), env = { GIT_INDEX_FILE: index };
    try {
      await this.run(wt.path, ['read-tree', wt.base], { env });
      const modes = new Map<string, string>();
      for (const line of (await this.run(wt.path, ['ls-files', '-s', '-z'], { env })).out.toString('utf8').split('\0').filter(Boolean)) { const m = /^(\d{6}) [0-9a-f]+ \d\t(.+)$/s.exec(line); if (m) modes.set(m[2]!, m[1]!); }
      const nil = '0'.repeat(wt.base.length);
      const input = updates.map(u => u.oid ? `${modes.get(u.path) === '100755' ? '100755' : '100644'} ${u.oid}\t${u.path}\0` : `0 ${nil}\t${u.path}\0`).join('');
      if (input) await this.run(wt.path, ['update-index', '-z', '--index-info'], { env, input });
      const tree = await this.text(wt.path, ['write-tree'], { env });
      return await this.text(wt.path, ['commit-tree', tree, '-p', wt.base, '-m', message]);
    } finally { fs.rmSync(index, { force: true }); }
  }

  /**
   * Brings the project's current state into the worktree before dependent work: files only the project changed are
   * copied, files both changed are merged (overlaps are written with conflict markers for the agent to resolve), the
   * worktree's own changes stay. The new base is the project's state now.
   */
  async refresh(wt: AgentWorktree, handle: string, prepared = false): Promise<RefreshResult & { worktree: AgentWorktree }> {
    const project = await this.snapshot(wt.repoTop, `Lattice Aspect snapshot of the project for @${handle}`);
    const changed = (await this.run(wt.path, ['diff-tree', '-r', '-z', '--no-renames', '--name-status', wt.base, project.commit])).out.toString('utf8').split('\0').filter(Boolean);
    const files: MergeFile[] = []; let conflicts = 0;
    const previousFileSnapshots: Record<string, string | null> = {};
    for (let i = 0; i + 1 < changed.length; i += 2) {
      const p = changed[i + 1]!, status: ChangeStatus = changed[i] === 'A' ? 'added' : changed[i] === 'D' ? 'deleted' : 'modified';
      const target = path.join(wt.path, p), ours = this.readOrNull(target);
      previousFileSnapshots[p] = ours === null ? null : sha(ours);
      const base = await this.blob(wt.path, wt.base, p), theirs = await this.blob(wt.path, project.commit, p);
      const m = await this.merge3(ours, base, theirs, [`@${handle}`, 'base', 'project']);
      if (m.outcome === 'conflict') { conflicts++; if (m.conflicted) this.writeAtomic(target, m.conflicted); files.push({ path: p, status, outcome: 'conflict', detail: m.conflicted ? 'Conflict markers were written into this file.' : m.detail }); }
      else { if (m.outcome !== 'unchanged') this.writeAtomic(target, m.result); files.push({ path: p, status, outcome: m.outcome }); }
    }
    // Only a verified idle spare can change its starting point. A project edit since preparation
    // would otherwise appear as a teammate's untracked/unstaged work. Never reset an existing writer.
    if (prepared && !conflicts && changed.length) {
      const old = wt.initialHead ?? wt.base;
      if (await this.text(wt.path, ['symbolic-ref', '-q', 'HEAD']) !== `refs/heads/${wt.branch}`
          || await this.text(wt.path, ['rev-parse', 'HEAD']) !== old
          || (await this.run(wt.path, ['diff-index', '--cached', '--quiet', old, '--'], { ok: [1] })).code !== 0) {
        throw coded('This working copy changed during preparation. Its branch was kept.', 'CONFLICT');
      }
      // A two-tree merge touches only the index, preserving any conflicting staged change.
      await this.run(wt.path, ['read-tree', '-i', '-m', old, project.commit]);
      await this.run(wt.path, ['update-ref', `refs/heads/${wt.branch}`, project.commit, old]);
      wt = { ...wt, initialHead: project.commit };
    }
    const nextWt = this.setBase(wt, project.commit);
    await this.emitRevisionMoved({ worktree: nextWt, worktreeId: worktreeIdentity(nextWt), previousBase: wt.base, nextBase: project.commit, changedFiles: files.map(f => ({ path: f.path, status: f.status })), previousFileSnapshots, reason: 'refresh', projectRel: wt.rel, repositoryRoot: wt.repoTop });
    return { files, conflicts, base: project.commit, at: now(), worktree: nextWt };
  }
}
