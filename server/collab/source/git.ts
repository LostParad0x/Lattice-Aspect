import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { gitExecutable } from '../../lib/git-safety.js';
import { FILE_MODES, OID_RE, caseCollision, sourcePathProblem, type CommitMeta, type FileMode, type SourceFile } from '../../../shared/collab/source.js';

/**
 * Git for source proposals (Shared projects package 4D), through the `git` binary in bounded child processes: fixed
 * argument lists, never a shell string; at most GIT_LIMITS.running at once and GIT_LIMITS.waiting waiting (more are
 * refused `busy`); each run ends at its time limit (the process this started is killed by its own handle) and its output is
 * capped. Every run is in the project's attached checkout, with:
 *
 * - hooks off (`core.hooksPath` names a folder that does not exist), the file system monitor off, no external diff or
 *   text conversion, paths written as they are (`core.quotePath=false`), no pager, no prompt for credentials;
 * - plumbing commands where porcelain would read the person's display settings (diff-tree, not diff), so a patch is the
 *   same bytes whatever the person's Git configuration says about prefixes or colours;
 * - temporary indexes of its own (GIT_INDEX_FILE) whenever a tree is built, so the person's own index, working tree and
 *   checked-out branch are never changed. The only refs written are the project's accepted ref and a branch a person asked
 *   for by name, each with compare-and-swap (`update-ref <ref> <new> <old>`).
 *
 * Nothing here reads another machine's `.git`: what crosses between installations is a patch and the ids that pin it.
 */

export const GIT_LIMITS = { running: 4, waiting: 32, timeoutMs: 60_000, outputBytes: 80 * 1024 * 1024, errorChars: 2000 } as const;

export class GitError extends Error {
  readonly code: 'git-failed' | 'busy' | 'timeout' | 'too-large' | 'not-a-repo';
  readonly stderr: string;
  constructor(code: GitError['code'], message: string, stderr = '') {
    super(message);
    this.name = 'GitError';
    this.code = code;
    this.stderr = stderr;
  }
}

export interface GitResult { code: number; stdout: Buffer; stderr: string }
export interface GitRunOptions { input?: Buffer | string; env?: Record<string, string>; timeoutMs?: number; maxOut?: number; okCodes?: number[] }

let running = 0;
const queue: Array<() => void> = [];
const NO_HOOKS = path.join(os.tmpdir(), `lattice-aspect-no-hooks-${randomBytes(8).toString('hex')}`);

/**
 * The environment a Git run starts from: this process's, without any GIT_ variable (a GIT_DIR, GIT_INDEX_FILE or
 * GIT_WORK_TREE inherited from whatever started the app would point Git somewhere else); each run then sets its own.
 */
function baseEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^GIT_/i.test(k)) env[k] = v;
  return env;
}

/** Test seam: what the bounded runner holds now. */
export const gitLoad = (): { running: number; waiting: number } => ({ running, waiting: queue.length });

async function slot(): Promise<() => void> {
  if (running >= GIT_LIMITS.running) {
    if (queue.length >= GIT_LIMITS.waiting) throw new GitError('busy', 'Too much Git work is waiting on this device; try again in a moment.');
    await new Promise<void>((resolve) => queue.push(resolve));
  }
  running += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    running -= 1;
    queue.shift()?.();
  };
}

/** Runs `git <args>` in `cwd` with the fixed safety settings above. Rejects with GitError on a code not in `okCodes` ([0]). */
export async function git(cwd: string, args: readonly string[], o: GitRunOptions = {}): Promise<GitResult> {
  const release = await slot();
  try {
    return await new Promise<GitResult>((resolve, reject) => {
      const full = ['-c', `core.hooksPath=${NO_HOOKS}`, '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false', '-c', 'diff.external=', '-c', 'color.ui=false', '--no-pager', ...args];
      // git by its absolute path, as the rest of the app finds it (lib/git-safety.ts): never a bare name, which Windows would
      // also look for in the folder the command runs in
      const exe = gitExecutable();
      if (!exe) { reject(new GitError('git-failed', 'Git was not found on this PC. Install Git, or name it in Settings, and try again.')); return; }
      const child = spawn(exe, full, {
        cwd, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...baseEnv(), GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_ASKPASS: '', SSH_ASKPASS: '', LC_ALL: 'C', LANG: 'C', ...o.env },
      });
      const out: Buffer[] = [];
      let outBytes = 0, err = '', done = false, over = false;
      const max = o.maxOut ?? GIT_LIMITS.outputBytes;
      const finish = (fn: () => void) => { if (done) return; done = true; clearTimeout(timer); fn(); };
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* already gone */ }
        finish(() => reject(new GitError('timeout', `Git did not finish within ${Math.round((o.timeoutMs ?? GIT_LIMITS.timeoutMs) / 1000)} seconds.`)));
      }, o.timeoutMs ?? GIT_LIMITS.timeoutMs);
      timer.unref?.();
      child.stdout.on('data', (b: Buffer) => {
        outBytes += b.length;
        if (outBytes > max) {
          if (!over) { over = true; try { child.kill(); } catch { /* already gone */ } finish(() => reject(new GitError('too-large', 'Git wrote more than this device takes from one command.'))); }
          return;
        }
        out.push(b);
      });
      child.stderr.on('data', (b: Buffer) => { if (err.length < GIT_LIMITS.errorChars) err += b.toString('utf8').slice(0, GIT_LIMITS.errorChars - err.length); });
      child.on('error', (e) => finish(() => reject(new GitError('git-failed', `Git could not be started (${(e as NodeJS.ErrnoException).code ?? 'error'}).`))));
      child.on('close', (code) => finish(() => {
        const r: GitResult = { code: code ?? -1, stdout: Buffer.concat(out), stderr: err };
        if ((o.okCodes ?? [0]).includes(r.code)) resolve(r);
        else reject(new GitError('git-failed', `git ${args[0]} failed (${r.code}).`, err));
      }));
      child.stdin.on('error', () => { /* the process ended before reading all of it: its code says why */ });
      if (o.input !== undefined) child.stdin.end(o.input); else child.stdin.end();
    });
  } finally {
    release();
  }
}

const text = (r: GitResult) => r.stdout.toString('utf8').trim();
const oid = (s: string): string => { if (!OID_RE.test(s)) throw new GitError('git-failed', 'Git answered with something that is not an object id.'); return s; };

// ---------------------------------------------------------------- the checkout

/** The checkout's top folder as Git sees it, compared with the folder given (by real path): null when it is not one. */
export async function checkoutTop(root: string): Promise<string | null> {
  try {
    const r = await git(root, ['rev-parse', '--show-toplevel'], { timeoutMs: 15_000 });
    const top = fs.realpathSync.native(text(r));
    return top.toLowerCase() === fs.realpathSync.native(root).toLowerCase() ? top : null;
  } catch { return null; }
}

export async function objectFormat(root: string): Promise<'sha1' | 'sha256'> {
  const r = await git(root, ['rev-parse', '--show-object-format'], { okCodes: [0, 128, 129] });
  return text(r) === 'sha256' ? 'sha256' : 'sha1';
}

export async function isShallow(root: string): Promise<boolean> {
  return text(await git(root, ['rev-parse', '--is-shallow-repository'])) === 'true';
}

/** The commit a name resolves to here (a branch, HEAD, a ref), or null when there is none. */
export async function resolveCommit(root: string, rev: string): Promise<string | null> {
  if (rev.startsWith('-')) return null;
  const r = await git(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{commit}`], { okCodes: [0, 1, 128] });
  return r.code === 0 ? oid(text(r)) : null;
}

/** Whether this checkout holds the commit (missing history is refused visibly, never guessed at). */
export async function hasCommit(root: string, commit: string): Promise<boolean> {
  const r = await git(root, ['cat-file', '-e', `${oid(commit)}^{commit}`], { okCodes: [0, 1, 128] });
  return r.code === 0;
}

export async function treeOf(root: string, commit: string): Promise<string> {
  return oid(text(await git(root, ['rev-parse', '--verify', `${oid(commit)}^{tree}`])));
}

export async function currentBranch(root: string): Promise<string | null> {
  const r = await git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { okCodes: [0, 1, 128] });
  return r.code === 0 ? text(r) || null : null;
}

/** Changed or untracked files in the working tree (ignored files are not counted), at most 100,000. */
export async function dirtyCount(root: string): Promise<number> {
  const r = await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=none'], { maxOut: 16 * 1024 * 1024 });
  const parts = r.stdout.toString('utf8').split('\0');
  let n = 0;
  for (let i = 0; i < parts.length; i++) {
    const s = parts[i]!;
    if (!/^[ MADRCUT?!]{2} /.test(s)) continue;
    n += 1;
    // a rename or copy is followed by the path it came from
    if (s[0] === 'R' || s[0] === 'C') i += 1;
  }
  return n;
}

export async function readRef(root: string, ref: string): Promise<string | null> {
  const r = await git(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', ref], { okCodes: [0, 1, 128] });
  return r.code === 0 ? oid(text(r)) : null;
}

const zero = (sample: string) => '0'.repeat(sample.length === 64 ? 64 : 40);

/** Moves a ref from `old` (null: it must not exist) to `next`, or fails without moving it. */
export async function updateRef(root: string, ref: string, next: string, old: string | null, why: string): Promise<void> {
  await git(root, ['update-ref', '-m', why.slice(0, 200), ref, oid(next), old ? oid(old) : zero(next)]);
}

/** Whether a branch name is one Git takes. */
export async function validBranch(root: string, name: string): Promise<boolean> {
  if (name.startsWith('-')) return false;
  const r = await git(root, ['check-ref-format', '--branch', name], { okCodes: [0, 1, 128] });
  return r.code === 0;
}

// ---------------------------------------------------------------- trees through temporary indexes

/** A temporary index file of this engine's own; removed by the caller's `done`. */
function tempIndex(tmpDir: string): { file: string; done: () => void } {
  fs.mkdirSync(tmpDir, { recursive: true });
  const file = path.join(tmpDir, `index-${randomBytes(12).toString('hex')}`);
  return { file, done: () => { for (const f of [file, `${file}.lock`]) { try { fs.rmSync(f, { force: true }); } catch { /* left for the next start */ } } } };
}

/**
 * The working tree as a tree object: tracked changes and untracked files that are not ignored, built in a copy of the
 * person's own index (so unchanged files are not hashed again) that is thrown away afterwards. Writes blob objects; never
 * changes the person's index, branch or files.
 */
export async function workingTree(root: string, tmpDir: string): Promise<string> {
  const t = tempIndex(tmpDir);
  try {
    const real = text(await git(root, ['rev-parse', '--git-path', 'index']));
    const realPath = path.isAbsolute(real) ? real : path.join(root, real);
    try { fs.copyFileSync(realPath, t.file); } catch { /* no index yet: built from nothing */ }
    const env = { GIT_INDEX_FILE: t.file };
    await git(root, ['add', '-A', '--', '.'], { env });
    return oid(text(await git(root, ['write-tree'], { env })));
  } finally { t.done(); }
}

export interface ApplyOutcome { tree: string | null; conflicts: Array<{ path: string; base: string | null; current: string | null; proposed: string | null }> }

/**
 * A patch applied to a tree in a temporary index: the resulting tree, or (with `threeWay`) the paths that conflict with
 * the blob ids of their base, current and proposed versions (Git's stages 1, 2 and 3). Nothing outside the object store
 * changes.
 */
export async function applyToTree(root: string, tmpDir: string, tree: string, patchFile: string, threeWay = false): Promise<ApplyOutcome> {
  const t = tempIndex(tmpDir);
  try {
    const env = { GIT_INDEX_FILE: t.file };
    await git(root, ['read-tree', oid(tree)], { env });
    const r = await git(root, ['apply', '--cached', '--whitespace=nowarn', '-p1', ...(threeWay ? ['--3way'] : []), patchFile], { env, okCodes: [0, 1] });
    if (r.code !== 0) {
      if (!threeWay) return { tree: null, conflicts: [] };
      const u = await git(root, ['ls-files', '-u', '-z'], { env });
      const byPath = new Map<string, { base: string | null; current: string | null; proposed: string | null }>();
      for (const line of u.stdout.toString('utf8').split('\0')) {
        const m = /^\d{6} ([0-9a-f]{40,64}) ([123])\t(.+)$/.exec(line);
        if (!m) continue;
        const e = byPath.get(m[3]!) ?? { base: null, current: null, proposed: null };
        if (m[2] === '1') e.base = m[1]!; else if (m[2] === '2') e.current = m[1]!; else e.proposed = m[1]!;
        byPath.set(m[3]!, e);
      }
      if (byPath.size === 0) return { tree: null, conflicts: [] };
      return { tree: null, conflicts: [...byPath].map(([p, e]) => ({ path: p, ...e })) };
    }
    return { tree: oid(text(await git(root, ['write-tree'], { env }))), conflicts: [] };
  } finally { t.done(); }
}

/** A tree with the given files' contents put at their paths (a mode kept when the file was there, regular otherwise). */
export async function treeWithTexts(root: string, tmpDir: string, tree: string, files: ReadonlyArray<{ path: string; text: string }>): Promise<string> {
  const t = tempIndex(tmpDir);
  try {
    const env = { GIT_INDEX_FILE: t.file };
    await git(root, ['read-tree', oid(tree)], { env });
    for (const f of files) {
      const blob = oid(text(await git(root, ['hash-object', '-w', '--stdin'], { input: Buffer.from(f.text, 'utf8') })));
      const ls = await git(root, ['ls-files', '-s', '-z', '--', f.path], { env });
      const existing = /^(\d{6}) /.exec(ls.stdout.toString('utf8'));
      const mode = existing && (FILE_MODES as readonly string[]).includes(existing[1]!) ? existing[1]! : '100644';
      await git(root, ['update-index', '--add', '--cacheinfo', `${mode},${blob},${f.path}`], { env });
    }
    return oid(text(await git(root, ['write-tree'], { env })));
  } finally { t.done(); }
}

/** Every path a tree holds, for the case-collision check (bounded by the runner's output cap). */
export async function treePaths(root: string, tree: string): Promise<string[]> {
  const r = await git(root, ['ls-tree', '-r', '-z', '--name-only', '--full-tree', oid(tree)]);
  return r.stdout.toString('utf8').split('\0').filter(Boolean);
}

export interface TreeDiff { files: SourceFile[]; refused: { code: 'submodule' | 'symlink' | 'bad-path' | 'case-collision' | 'too-large'; detail: string } | null }

/**
 * What changed between two trees, from `diff-tree --raw -z` with rename detection: each file's path (and old path for a
 * rename), change, modes and blob ids. A link, a submodule, a path any participant's checkout could not hold, or more
 * files than a proposal names are reported as the refusal, never dropped quietly.
 */
export async function diffTrees(root: string, from: string, to: string, maxFiles: number): Promise<TreeDiff> {
  const r = await git(root, ['diff-tree', '-r', '-z', '--raw', '-M', '--no-ext-diff', '--no-textconv', oid(from), oid(to)], { maxOut: 64 * 1024 * 1024 });
  const parts = r.stdout.toString('utf8').split('\0');
  const files: SourceFile[] = [];
  for (let i = 0; i < parts.length; i++) {
    const head = parts[i]!;
    if (!head.startsWith(':')) continue;
    const m = /^:(\d{6}) (\d{6}) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) ([AMDRTC])(\d*)$/.exec(head);
    if (!m) throw new GitError('git-failed', 'Git described a change this device does not read.');
    const [, oldMode, newMode, oldBlob, newBlob, status] = m as unknown as [string, string, string, string, string, string];
    const first = parts[++i]!;
    const second = status === 'R' || status === 'C' ? parts[++i]! : null;
    const p = second ?? first;
    for (const mode of [oldMode, newMode]) {
      if (mode === '160000') return { files: [], refused: { code: 'submodule', detail: `${p} is a submodule; submodules are not exchanged between computers in this version.` } };
      if (mode === '120000') return { files: [], refused: { code: 'symlink', detail: `${p} is a symbolic link; links are not exchanged between computers.` } };
    }
    for (const name of [first, second]) {
      if (name === null) continue;
      const problem = sourcePathProblem(name);
      if (problem) return { files: [], refused: { code: 'bad-path', detail: `${name.slice(0, 200)} cannot be held by every checkout (${problem}).` } };
    }
    const nullOid = /^0+$/;
    const asMode = (s: string): FileMode | null => ((FILE_MODES as readonly string[]).includes(s) ? s as FileMode : null);
    const change = status === 'A' ? 'add' : status === 'D' ? 'delete' : status === 'R' ? 'rename' : status === 'C' ? 'add' : oldBlob === newBlob && oldMode !== newMode ? 'mode' : 'modify';
    files.push({
      path: p, from: status === 'R' ? first : null, change,
      mode: status === 'D' ? null : asMode(newMode), oldMode: status === 'A' || status === 'C' ? null : asMode(oldMode),
      blob: status === 'D' || nullOid.test(newBlob) ? null : newBlob, oldBlob: status === 'A' || status === 'C' || nullOid.test(oldBlob) ? null : oldBlob,
    });
    if (files.length > maxFiles) return { files: [], refused: { code: 'too-large', detail: `A proposal changes at most ${maxFiles} files.` } };
  }
  const pair = caseCollision(files.map((f) => f.path));
  if (pair) return { files: [], refused: { code: 'case-collision', detail: `${pair[0].slice(0, 200)} and ${pair[1].slice(0, 200)} differ only in letter case.` } };
  return { files, refused: null };
}

/** The binary patch between two trees: plumbing output with full object ids and fixed prefixes, the same on every machine. */
export async function patchBetween(root: string, from: string, to: string, maxBytes: number): Promise<Buffer> {
  const r = await git(root, ['diff-tree', '-r', '-p', '--binary', '--full-index', '-M', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', oid(from), oid(to)], { maxOut: maxBytes });
  return r.stdout;
}

/** Paths among `paths` that Git attributes to the LFS filter here (their content would be a pointer, not the file). */
export async function lfsPaths(root: string, paths: readonly string[]): Promise<string[]> {
  if (paths.length === 0) return [];
  const r = await git(root, ['check-attr', '--stdin', '-z', 'filter'], { input: `${paths.join('\0')}\0` });
  const parts = r.stdout.toString('utf8').split('\0');
  const out: string[] = [];
  for (let i = 0; i + 2 < parts.length; i += 3) if (parts[i + 2] === 'lfs') out.push(parts[i]!);
  return out;
}

/**
 * The commit an accepted revision is: made from its tree, parent and recorded metadata with the person's own commit
 * signing off, so every machine that makes it again gets the same id.
 */
export async function commitTree(root: string, tree: string, parent: string, meta: CommitMeta): Promise<string> {
  const date = `${meta.time} +0000`;
  const env = {
    GIT_AUTHOR_NAME: meta.author.name, GIT_AUTHOR_EMAIL: meta.author.email, GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: meta.committer.name, GIT_COMMITTER_EMAIL: meta.committer.email, GIT_COMMITTER_DATE: date,
  };
  const r = await git(root, ['-c', 'i18n.commitEncoding=UTF-8', 'commit-tree', oid(tree), '-p', oid(parent), '--no-gpg-sign', '-F', '-'], { env, input: Buffer.from(meta.message, 'utf8') });
  return oid(text(r));
}

/** A blob's bytes, up to `max` (null past it). */
export async function blobBytes(root: string, blob: string, max: number): Promise<Buffer | null> {
  try { return (await git(root, ['cat-file', 'blob', oid(blob)], { maxOut: max })).stdout; } catch (e) { if (e instanceof GitError && e.code === 'too-large') return null; throw e; }
}

/** Adds a worktree for an existing branch at a new folder (absolute, not there yet, its parent there). */
export async function addWorktree(root: string, folder: string, branch: string): Promise<void> {
  await git(root, ['worktree', 'add', '--end-of-options', folder, branch], { timeoutMs: 120_000 });
}
