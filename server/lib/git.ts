import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ProjectGitState, RepoIdentity } from '../../shared/types.js';
import { nowIso } from './ids.js';
import { isInside, looksLikeSecretPath, realpathLenient } from './paths.js';
import { withoutServiceSecrets } from './service-secrets.js';
import { FILTER_LIST_ARGS, FILTER_LIST_UNSCOPED_ARGS, GIT_READ_ARGS, GIT_READ_ENV, GIT_USAGE_EXIT, filterOverridesFrom, gitExecutable, readsThroughFilters } from './git-safety.js';
import type { HandoffRefs } from '../../shared/orchestration.js';
let jobDeadline = Infinity, gitTimeout = 15000;
/** Worker-local deadline; read-only observation carries no process or session authority. */
export function evidenceDeadline(deadline: number, callTimeout: number) { jobDeadline = deadline; gitTimeout = callTimeout; }

/**
 * Read-only git observation. Every call uses --no-optional-locks so observing a repository never
 * takes the index lock or rewrites the index (safe next to a live agent session in the same repo). The folders observed
 * are projects, agents' working folders and checkouts, none of which the app made, so git runs by its absolute path and
 * nothing the repository's own config names may run (security review 6.3, M1; lib/git-safety.ts): no fsmonitor, hooks,
 * signature check, lazy fetch or transport, and before a status the repository's own filter drivers are emptied.
 */
function git(cwd: string, args: string[], input?: string, limitMs = Infinity): { ok: boolean; out: string } {
  const remaining = jobDeadline - Date.now();
  if (remaining <= 0) throw new Error('Repository observation deadline exceeded.');
  const exe = gitExecutable();
  if (!exe) return { ok: false, out: 'git was not found on an absolute PATH entry.' };
  const run = (argv: readonly string[], stdin?: string) => spawnSync(exe, [...GIT_READ_ARGS, ...argv], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    // the trunk's per-call limit (writerRoot's ls-files) bounds the filter listing and the call alike
    timeout: Math.max(1, Math.min(gitTimeout, jobDeadline - Date.now(), limitMs)),
    env: { ...withoutServiceSecrets(process.env), ...GIT_READ_ENV },
    maxBuffer: 32 * 1024 * 1024,
    input: stdin,
  });
  let filters: string[] = [];
  if (readsThroughFilters(args)) {
    let listed = run(FILTER_LIST_ARGS), scoped = true;
    if (listed.status === GIT_USAGE_EXIT) { listed = run(FILTER_LIST_UNSCOPED_ARGS); scoped = false; }
    if (listed.error && (listed.error as NodeJS.ErrnoException).code === 'ETIMEDOUT') throw new Error('Repository Git observation timed out.');
    const emptied = filterOverridesFrom({ code: listed.error ? null : listed.status, out: listed.stdout || '' }, scoped);
    if (!emptied) return { ok: false, out: 'The repository\'s filter drivers could not be listed, so git did not run.' };
    filters = emptied;
  }
  const r = run([...filters, ...args], input);
  if (r.error && (r.error as NodeJS.ErrnoException).code === 'ETIMEDOUT') throw new Error('Repository Git observation timed out.');
  if (r.error || r.status !== 0 && !(args[0] === 'check-ignore' && r.status === 1)) return { ok: false, out: (r.stderr || '').trim() };
  return { ok: true, out: (r.stdout || '').replace(/\r?\n$/, '') };
}

/** Identify a repository by its resolved paths, never by its name. Returns undefined when `dir` is not in a git work tree. */
export function identifyRepo(dir: string, exact = false): RepoIdentity | undefined {
  if (!dir || !fs.existsSync(dir)) return undefined;
  const top = git(dir, ['rev-parse', '--show-toplevel']);
  if (!top.ok || !top.out) return undefined;
  const rootPath = path.resolve(top.out);
  if (exact && path.resolve(dir).toLowerCase() !== rootPath.toLowerCase()) return undefined;
  const common = git(dir, ['rev-parse', '--git-common-dir']);
  const gitDir = git(dir, ['rev-parse', '--git-dir']);
  const commonDir = common.ok ? path.resolve(dir, common.out) : undefined;
  const isLinkedWorktree = common.ok && gitDir.ok && path.resolve(dir, gitDir.out) !== path.resolve(dir, common.out);
  const remote = git(dir, ['remote', 'get-url', 'origin']);
  return {
    rootPath,
    commonDir,
    worktreePath: isLinkedWorktree ? rootPath : undefined,
    remoteUrl: remote.ok ? remote.out : undefined,
    observedAt: nowIso(),
  };
}

/** Branch, short HEAD and how many files have uncommitted changes. Undefined when `dir` is not a git work tree. */
export function gitState(dir: string | undefined): ProjectGitState | undefined {
  if (!dir || !fs.existsSync(dir)) return undefined;
  const top = git(dir, ['rev-parse', '--show-toplevel']);
  if (!top.ok || path.resolve(top.out).toLowerCase() !== path.resolve(dir).toLowerCase()) return undefined;
  const sym = git(dir, ['symbolic-ref', '--short', '-q', 'HEAD']);
  const head = git(dir, ['rev-parse', '--verify', '-q', '--short', 'HEAD']);
  // a submodule's own status would run with its own config, whose filter drivers are not emptied: submodules are not entered
  const status = git(dir, ['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=dirty']);
  if (!status.ok) return undefined;
  let dirty = 0;
  if (status.ok && status.out) {
    const entries = status.out.split('\0').filter(Boolean);
    for (let i = 0; i < entries.length; i++) {
      // Renames and copies carry the original path as the next entry (porcelain v1 -z: "XY new\0old").
      if (entries[i]![0] === 'R' || entries[i]![0] === 'C') i++;
      dirty++;
    }
  }
  return {
    branch: sym.ok ? sym.out : head.ok ? `detached at ${head.out}` : undefined,
    head: head.ok ? head.out : undefined,
    dirty,
    ...(head.ok ? {} : { unborn: true }),
  };
}

export interface TreeState {
  root: string;
  branch?: string;
  /** Full HEAD hash (short in `head`). */
  headFull?: string;
  head?: string;
  dirty: number;
  /** A merge, rebase, cherry-pick or revert in progress. */
  inProgress?: string;
  /**
   * Hash of HEAD, the branch, every uncommitted path's status and any operation in progress: what a review rests on.
   * The idea follows Orgtree's tree fingerprint (engine/backend/orgtree/workevidence.py; see THIRD_PARTY_NOTICES.md).
   */
  tree: string;
  /** Content identities of existing dirty work. These are observations, never authorship claims. */
  files?: Array<{ path: string; status: string; hash: string; strength?: 'content' | 'metadata' | 'path'; omission?: string }>;
  strength?: 'content' | 'qualified';
  omittedFiles?: number;
}

/** Resolve the top-level path without enumerating files or borrowing an enclosing repository's facts. */
export function repositoryRoot(dir: string | undefined): string | undefined {
  if (!dir || !fs.existsSync(dir)) return undefined;
  const top = git(dir, ['rev-parse', '--show-toplevel']);
  return top.ok && top.out ? path.resolve(top.out) : undefined;
}
/** Resolve evidence without enumerating an enclosing home repository. A worktree association must share
 * the exact canonical Git common directory of an independently authorized project repository. */
export function authorizedEvidenceRoot(cwd: string | undefined, projectRoot: string | undefined): string | undefined {
  const local = (p: string | undefined) => !!p && !/^[\\/]{2}|^\\/.test(p);
  if (!local(cwd)) return local(projectRoot) ? projectRoot : undefined;
  if (!local(projectRoot)) return undefined; // Only independently owned managed scratch may supply its own root.
  const top = repositoryRoot(cwd), project = realpathLenient(projectRoot!);
  if (!top) return projectRoot;
  const root = realpathLenient(top);
  if (isInside(project, root)) return root;
  const projectTop = repositoryRoot(project);
  if (!projectTop || path.resolve(projectTop).toLowerCase() !== path.resolve(project).toLowerCase()) return projectRoot;
  const common = (dir: string) => { const value = git(dir, ['rev-parse', '--git-common-dir']); return value.ok && value.out ? realpathLenient(path.resolve(dir, value.out)).toLowerCase() : undefined; };
  const expected = common(project);
  return expected && common(root) === expected ? root : projectRoot;
}
/**
 * The folder whose writer lock a turn takes (review of 2026-11-11): the repository the folder is in, one writer per
 * repository as before, unless that repository's top is the home folder or a drive root. Those only contain the work (a
 * home folder kept in git made every writer under it one writer, "Another Agentic OS writer holds this repository"), so the
 * folder itself is the key, provided that repository tracks nothing in the folder (second review of 2026-11-11): a folder
 * whose files it does track is part of its working tree, and its writers share the repository's key as before. That is one
 * `git ls-files` of the folder, limited to 5 s; one that fails or runs out keys on the repository (the safe side). The same
 * folder always gets the same key, whoever asks and whether or not a project is known.
 */
export function writerRoot(cwd: string, home = os.homedir()): string {
  const top = repositoryRoot(cwd);
  if (!top) return cwd;
  const same = (a: string, b: string) => path.resolve(a).replace(/[\\/]+$/, '').toLowerCase() === path.resolve(b).replace(/[\\/]+$/, '').toLowerCase();
  const real = realpathLenient(top);
  if (!(same(real, realpathLenient(home)) || same(real, path.parse(real).root)) || same(real, realpathLenient(cwd))) return top;
  try { const tracked = git(cwd, ['ls-files', '-z', '--', '.'], undefined, 5000); return tracked.ok && !tracked.out ? cwd : top; }
  catch { return top; }
}
export function authorizedRecordedEvidenceRoot(refs: HandoffRefs | undefined, projectRoot: string | undefined): string | undefined {
  if (!refs?.root || refs.scope?.version !== 1) return undefined;
  if (refs.scope.projectRoot && (!projectRoot || path.resolve(refs.scope.projectRoot).toLowerCase() !== path.resolve(projectRoot).toLowerCase())) return undefined;
  const authorized = refs.scope.managedScratch ? refs.scope.sourceCwd : authorizedEvidenceRoot(refs.scope.sourceCwd, refs.scope.projectRoot);
  return authorized && path.resolve(authorized).toLowerCase() === path.resolve(refs.root).toLowerCase() ? authorized : undefined;
}

/** Git's untracked recursion can follow Windows junctions. Enumerate locally with lstat, never following links;
 * ask Git only whether these already bounded literal names are ignored. Tracked changes still come from status. */
function untrackedEntries(root: string, tracked: Set<string>): { paths: string[]; truncated: boolean } {
  const key = (name: string) => process.platform === 'win32' ? name.toLowerCase() : name;
  tracked = new Set([...tracked].map(key));
  const paths: string[] = [], queue = ['']; let inspected = 0, truncated = false;
  while (queue.length) {
    // One supported stdin request covers a bounded breadth-first batch, including hundreds of ordinary
    // sibling directories. Never ask Git to recurse through junctions or ignored/protected directories.
    const selected: string[] = [];
    while (queue.length && selected.length < 2000 && !truncated) {
      const parent = queue.shift()!;
      const names: string[] = [];
      let directory: fs.Dir;
      try { directory = fs.opendirSync(path.join(root, parent)); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
      try { let entry: fs.Dirent | null; while ((entry = directory.readSync())) { if (++inspected > 20_000) { truncated = true; break; } names.push(entry.name); } } finally { directory.closeSync(); }
      selected.push(...names.sort().filter(name => name !== '.git').map(name => parent ? `${parent}/${name}` : name));
    }
    const ignored = selected.length ? git(root, ['check-ignore', '-z', '--stdin'], selected.join('\0') + '\0') : { ok: true, out: '' };
    if (!ignored.ok) throw new Error('Ignore inventory unavailable');
    const skips = new Set(ignored.out.split('\0'));
    for (const rel of selected) {
      if (skips.has(rel)) continue;
      let stat: fs.Stats;
      try { stat = fs.lstatSync(path.join(root, rel)); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
      if (stat.isSymbolicLink()) { if (!tracked.has(key(rel))) paths.push(rel); continue; }
      if (stat.isDirectory()) {
        // Nested repositories, protected directories and overly deep trees get qualified directory metadata.
        if (looksLikeSecretPath(rel) || rel.split('/').length >= 32 || fs.existsSync(path.join(root, rel, '.git'))) { if (!tracked.has(key(rel))) paths.push(rel); }
        else queue.push(rel);
      } else if (!tracked.has(key(rel))) paths.push(rel);
    }
    if (truncated) break;
  }
  return { paths: paths.sort(), truncated };
}

function linkedAncestor(root: string, rel: string): { path: string; target: string } | undefined {
  let current = root;
  for (const segment of rel.split(/[\\/]/)) {
    current = path.join(current, segment);
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink()) return { path: path.relative(root, current), target: fs.readlinkSync(current) };
  }
  return undefined;
}
/** The repository's state as one comparable fingerprint, read-only. Only an exact repository root is inspected. */
export function treeState(dir: string | undefined): TreeState | undefined {
  // The root and the git directory in one rev-parse (package G, 2026-11-13; before, repositoryRoot's and a second one
  // below): it prints exactly what the two print, a line each, and fails exactly where --show-toplevel fails. Run in `dir`,
  // which is the root whenever the look goes on (checked below), so --git-dir prints what it printed run in the root.
  const located = dir && fs.existsSync(dir) ? git(dir, ['rev-parse', '--show-toplevel', '--git-dir']) : undefined;
  const lines = located?.ok ? located.out.split(/\r?\n/) : undefined;
  const root = lines?.length === 2 && lines[0] ? path.resolve(lines[0]) : lines ? repositoryRoot(dir) : undefined;
  if (!dir || !root) return undefined;
  // A scratch folder may live under an unrelated home-directory repository. Never enumerate that parent.
  const norm = (p: string) => path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
  if (norm(root) !== norm(dir)) return undefined;
  const sym = git(root, ['symbolic-ref', '--short', '-q', 'HEAD']);
  const head = git(root, ['rev-parse', '--verify', '-q', 'HEAD']);
  const status = git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=no', '--ignore-submodules=dirty']);
  const index = git(root, ['ls-files', '--stage', '-z']);
  if (!status.ok || !index.ok) return undefined;
  let untracked: ReturnType<typeof untrackedEntries>;
  try { untracked = untrackedEntries(root, new Set(index.out.split('\0').filter(Boolean).map(row => row.slice(row.indexOf('\t') + 1)))); }
  catch { return undefined; }
  // what is not two lines (a path with a line break in it) is asked as before
  const gitDir = lines?.length === 2 && lines[0] ? { ok: true, out: lines[1]! } : git(root, ['rev-parse', '--git-dir']);
  let inProgress: string | undefined;
  if (gitDir.ok) {
    const g = path.resolve(root, gitDir.out);
    for (const [marker, what] of [['MERGE_HEAD', 'merge'], ['REBASE_HEAD', 'rebase'], ['rebase-merge', 'rebase'], ['rebase-apply', 'rebase'], ['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert']] as const) {
      if (fs.existsSync(path.join(g, marker))) {
        inProgress = what;
        break;
      }
    }
  }
  let dirty = 0;
  const entries = [...(status.out ? status.out.split('\0').filter(Boolean) : []), ...untracked.paths.map(rel => `?? ${rel}`)];
  const files: NonNullable<TreeState['files']> = [];
  let bytes = 0;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!, rel = entry.slice(3), file = path.resolve(root, rel);
    dirty++;
    if (files.length >= 2000) { if (entry[0] === 'R' || entry[0] === 'C') i++; continue; }
    if (!isInside(root, file)) return undefined;
    let hash = 'deleted';
    let strength: 'content' | 'metadata' | 'path' = 'content', omission: string | undefined;
    try {
      const link = linkedAncestor(root, rel);
      if (link) {
        files.push({ path: rel, status: entry.slice(0, 2), hash: createHash('sha256').update(JSON.stringify(link)).digest('hex'), strength: 'path', omission: 'Link target was not traversed; target contents are outside this evidence.' });
        if (entry[0] === 'R' || entry[0] === 'C') i++;
        continue;
      }
      const stat = fs.lstatSync(file);
      omission = looksLikeSecretPath(rel) ? 'Sensitive-looking path: contents were not read.' : stat.size > 16_000_000 || bytes + stat.size > 64_000_000 ? 'Content inspection byte limit.' : stat.isDirectory() ? 'Nested directory/repository contents are not fingerprinted.' : undefined;
      if (omission) { strength = 'metadata'; hash = createHash('sha256').update(JSON.stringify({ size: stat.size, mtimeMs: stat.mtimeMs, mode: stat.mode, omission })).digest('hex'); }
      else if (stat.isSymbolicLink()) { strength = 'path'; hash = createHash('sha256').update(fs.readlinkSync(file)).digest('hex'); }
      else if (stat.isFile()) {
        if (!isInside(realpathLenient(root), realpathLenient(file))) return undefined;
        const fd = fs.openSync(file, 'r');
        try {
          const opened = fs.fstatSync(fd);
          if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size || opened.mtimeMs !== stat.mtimeMs) throw new Error('File changed during evidence capture');
          const buffer = Buffer.alloc(stat.size); fs.readSync(fd, buffer, 0, buffer.length, 0); bytes += buffer.length;
          const after = fs.fstatSync(fd); if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw new Error('File changed during evidence capture');
          hash = createHash('sha256').update(buffer).digest('hex');
        } finally { fs.closeSync(fd); }
      } else { strength = 'metadata'; omission = 'Non-regular entry; content unavailable.'; hash = `${stat.mode}:${stat.mtimeMs}`; }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { strength = 'metadata'; omission = 'Entry changed or could not be read during capture.'; hash = `unavailable:${entry}`; } }
    files.push({ path: rel, status: entry.slice(0, 2), hash, strength, ...(omission ? { omission } : {}) });
    if (entries[i]![0] === 'R' || entries[i]![0] === 'C') i++;
  }
  const headFull = head.ok && head.out ? head.out : undefined;
  // Index object IDs include staged content; dirty-file hashes include unstaged and untracked bytes.
  const tree = createHash('sha256').update([headFull ?? 'unborn', sym.ok ? sym.out : '', index.out, status.out, JSON.stringify(files), inProgress ?? ''].join('\0')).digest('hex');
  const omittedFiles = Math.max(0, dirty - files.length) + (untracked.truncated ? 1 : 0);
  return { root, ...(sym.ok && sym.out ? { branch: sym.out } : headFull ? { branch: `detached at ${headFull.slice(0, 7)}` } : {}), ...(headFull ? { headFull, head: headFull.slice(0, 7) } : {}), dirty, ...(inProgress ? { inProgress } : {}), tree, files, strength: omittedFiles || files.some(f => f.strength !== 'content') ? 'qualified' : 'content', omittedFiles };
}

export interface CommitInfo {
  hash: string;
  at: string;
  subject: string;
}

// ---------------------------------------------------------------- checkouts (upgrade plan 1.6, 2026-11-10)

/** One line of `git worktree list`: a checkout of the repository, as git itself lists it. */
export interface WorktreeEntry {
  path: string;
  head?: string;
  /** Short branch name; absent for a detached HEAD or a bare entry. */
  branch?: string;
  detached?: boolean;
  bare?: boolean;
  /** Locked (git worktree lock), with the reason given, if any. */
  locked?: string;
  /** Git says its folder is gone, with git's own reason. */
  prunable?: string;
  lastCommit?: CommitInfo;
}
export interface WorktreeListing {
  /** The main checkout: the first entry git lists. */
  main: string;
  common?: string;
  /** The branch others are compared with: origin's default when it exists here, else main, else master, else the main checkout's own. */
  defaultBranch?: string;
  worktrees: WorktreeEntry[];
}

/**
 * Every checkout of the repository whose root is exactly `dir` (the main checkout or one of its worktrees), with each
 * one's HEAD, branch and last commit. Read-only: a list, three or four small lookups and one log of the HEADs, none of
 * which reads a working tree. Undefined when `dir` is not a repository root.
 */
export function worktreeListing(dir: string | undefined): WorktreeListing | undefined {
  const root = repositoryRoot(dir);
  const norm = (p: string) => path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
  if (!dir || !root || norm(root) !== norm(dir)) return undefined;
  const list = git(root, ['worktree', 'list', '--porcelain']);
  if (!list.ok) return undefined;
  const worktrees: WorktreeEntry[] = [];
  for (const block of list.out.split(/\r?\n\r?\n/)) {
    let entry: WorktreeEntry | undefined;
    for (const line of block.split(/\r?\n/)) {
      const space = line.indexOf(' '), word = space === -1 ? line : line.slice(0, space), rest = space === -1 ? '' : line.slice(space + 1);
      if (word === 'worktree' && rest) entry = { path: path.resolve(rest) };
      else if (!entry) continue;
      else if (word === 'HEAD' && /^[0-9a-f]{40,64}$/.test(rest)) entry.head = rest;
      else if (word === 'branch') entry.branch = rest.replace(/^refs\/heads\//, '');
      else if (word === 'detached') entry.detached = true;
      else if (word === 'bare') entry.bare = true;
      else if (word === 'locked') entry.locked = rest.slice(0, 200);
      else if (word === 'prunable') entry.prunable = rest.slice(0, 200) || 'its folder is gone';
    }
    if (entry) worktrees.push(entry);
  }
  if (!worktrees.length) return undefined;
  const common = git(root, ['rev-parse', '--git-common-dir']);
  const local = (name: string | undefined) => !!name && /^[^\s~^:?*[\\]{1,200}$/.test(name) && git(root, ['rev-parse', '--verify', '-q', `refs/heads/${name}`]).ok;
  const origin = git(root, ['symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD']);
  const named = origin.ok ? origin.out.replace(/^origin\//, '') : undefined;
  const defaultBranch = local(named) ? named : local('main') ? 'main' : local('master') ? 'master' : worktrees[0]!.branch;
  // the last commit of every HEAD in one call (a commit two checkouts share is asked once)
  const heads = [...new Set(worktrees.map((w) => w.head).filter((h): h is string => !!h))].slice(0, 200);
  if (heads.length) {
    const log = git(root, ['log', '--no-walk=unsorted', '--format=%H%x1f%cI%x1f%s', ...heads]);
    if (log.ok) {
      const byHead = new Map(log.out.split('\n').map((line) => line.split('\x1f')).filter((p) => p.length === 3).map(([hash, at, subject]) => [hash!, { hash: hash!.slice(0, 7), at: new Date(at!).toISOString(), subject: subject!.slice(0, 300) }]));
      for (const w of worktrees) if (w.head && byHead.has(w.head)) w.lastCommit = byHead.get(w.head);
    }
  }
  return { main: worktrees[0]!.path, ...(common.ok && common.out ? { common: path.resolve(root, common.out) } : {}), ...(defaultBranch ? { defaultBranch } : {}), worktrees };
}

export interface CheckoutState {
  /** Files changed, staged or untracked. */
  dirty: number;
  /** What git ignores in it, at the level git reports it (a folder is one entry and is never entered). link: a junction or symbolic link. */
  ignored: Array<{ path: string; link: boolean }>;
  ignoredMore: number;
  /** Commits on HEAD that the default branch does not have. */
  ahead?: number;
  /** Commits on HEAD that no other branch or remote branch has. */
  own?: number;
  /** The newest write seen without reading the whole tree: its changed files, its top-level entries and git's own records for it. */
  lastWriteAt?: string;
}

/** The folder git keeps a checkout's own records in: .git itself, or where a worktree's .git file points. */
function gitDirOf(dir: string): string | undefined {
  const dot = path.join(dir, '.git');
  try {
    const st = fs.lstatSync(dot);
    if (st.isDirectory()) return dot;
    if (!st.isFile() || st.size > 4096) return undefined;
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dot, 'utf8'));
    return m ? path.resolve(dir, m[1]!) : undefined;
  } catch { return undefined; }
}

/**
 * One checkout's state (upgrade plan 1.6), read-only: one status that also lists what git ignores (never entering an
 * ignored folder), and for a worktree how far its HEAD is from the default branch and from every other branch. Links are
 * looked at with lstat and never followed. Undefined when `dir` is not a checkout or git cannot say.
 */
export function checkoutState(dir: string, opts: { head?: string; branch?: string; defaultBranch?: string; main?: boolean } = {}): CheckoutState | undefined {
  if (!dir || !gitDirOf(dir)) return undefined;
  const status = git(dir, ['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignored', '--ignore-submodules=dirty']);
  if (!status.ok) return undefined;
  const entries = status.out ? status.out.split('\0').filter(Boolean) : [], changed: string[] = [], ignoredAll: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!, rel = entry.slice(3).replace(/\/$/, '');
    if (entry.startsWith('!! ')) { ignoredAll.push(rel); continue; }
    changed.push(rel);
    // a rename or copy carries its original path as the next entry
    if (entry[0] === 'R' || entry[0] === 'C') i++;
  }
  // a link only when the entry itself is one and nothing on the way to it is: what sits behind a link is not this checkout's
  const isLink = (rel: string) => { try { const hit = linkedAncestor(dir, rel); return !!hit && path.normalize(hit.path) === path.normalize(rel); } catch { return false; } };
  const ignored = ignoredAll.slice(0, 40).map((rel) => ({ path: rel, link: isLink(rel) }));
  const out: CheckoutState = { dirty: changed.length, ignored, ignoredMore: Math.max(0, ignoredAll.length - ignored.length) };
  const head = opts.head && /^[0-9a-f]{40,64}$/.test(opts.head) ? opts.head : undefined;
  const refOk = (name: string | undefined): name is string => !!name && /^[^\s~^:?*[\\]{1,200}$/.test(name) && !name.startsWith('-');
  if (head && !opts.main) {
    if (refOk(opts.defaultBranch)) { const n = git(dir, ['rev-list', '--count', `refs/heads/${opts.defaultBranch}..${head}`]); if (n.ok && /^\d+$/.test(n.out)) out.ahead = Number(n.out); }
    if (out.ahead === 0) out.own = 0;
    else {
      const n = git(dir, ['rev-list', '--count', head, '--not', ...(refOk(opts.branch) ? [`--exclude=${opts.branch}`] : []), '--branches', '--remotes']);
      if (n.ok && /^\d+$/.test(n.out)) out.own = Number(n.out);
    }
  }
  // the newest write, from lstat alone: changed files, top-level entries and git's own records; nothing is opened or followed
  let newest = 0;
  const seen = (file: string) => { try { const t = fs.lstatSync(file).mtimeMs; if (t > newest) newest = t; } catch { /* gone meanwhile */ } };
  for (const rel of changed.slice(0, 200)) seen(path.join(dir, rel));
  try { for (const name of fs.readdirSync(dir).slice(0, 500)) if (name !== 'node_modules') seen(path.join(dir, name)); } catch { /* unreadable: the rest still counts */ }
  const own = gitDirOf(dir);
  if (own) for (const name of ['index', 'HEAD', 'ORIG_HEAD', path.join('logs', 'HEAD')]) seen(path.join(own, name));
  if (newest) out.lastWriteAt = new Date(newest).toISOString();
  return out;
}

/** Commits on the current branch since `sinceIso`, newest first: short hash, author date and subject only. */
export function recentCommits(dir: string | undefined, sinceIso: string, max = 20): CommitInfo[] {
  if (!dir || !fs.existsSync(dir)) return [];
  const top = repositoryRoot(dir);
  if (!top || path.resolve(top).toLowerCase() !== path.resolve(dir).toLowerCase()) return [];
  const r = git(dir, ['log', `--since=${sinceIso}`, `--max-count=${Math.max(1, Math.min(max, 200))}`, '--format=%h%x1f%aI%x1f%s']);
  if (!r.ok || !r.out) return [];
  return r.out
    .split('\n')
    .map((line) => line.split('\x1f'))
    .filter((p) => p.length === 3 && /^[0-9a-f]{4,40}$/.test(p[0]!))
    .map(([hash, at, subject]) => ({ hash: hash!, at: new Date(at!).toISOString(), subject: subject!.slice(0, 300) }));
}
