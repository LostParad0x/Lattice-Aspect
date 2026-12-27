import fs from 'node:fs';
import path from 'node:path';
import type { ActivityWorktree, ActivityTarget } from '../../shared/activity.js';
import type { Project } from '../../shared/types.js';
import { climbsOut, looksLikeSecretPath, realpathLenient } from '../lib/paths.js';

/**
 * Paths named in provider records are untrusted text. Before an event may say "this file", the path is validated and made
 * canonical: absolute (a relative one only against the folder the record says it ran in), `\\?\` prefixes and Git Bash
 * drive forms normalised, junctions and links resolved for the part that exists, compared case-insensitively on Windows.
 * Which working tree it lies in is read from `.git` entries on disk (a folder for a repository's own tree, a file for a
 * linked worktree) without running git. Nothing here grants access to anything; it only names.
 */

const WIN = process.platform === 'win32';
const MAX_PATH = 1024;
/** Characters a provider would never put in a real path; control characters are checked by code. */
const BAD = /[<>|"*?]/;
const hasControl = (s: string) => {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) < 32) return true;
  return false;
};

export const pathKey = (p: string) => (WIN ? p.toLowerCase() : p);

/** Bounded memo with a time to live: paths and worktrees rarely change, but they can. */
class Memo<V> {
  private readonly map = new Map<string, { at: number; v: V }>();
  constructor(
    private readonly max: number,
    private readonly ttlMs: number,
  ) {}
  get(k: string, make: () => V): V {
    const hit = this.map.get(k);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.v;
    const v = make();
    if (this.map.size >= this.max) this.map.delete(this.map.keys().next().value!);
    this.map.set(k, { at: Date.now(), v });
    return v;
  }
  clear(): void {
    this.map.clear();
  }
}

const canonicalMemo = new Memo<string>(8000, 60_000);
const worktreeMemo = new Memo<ActivityWorktree | undefined>(4000, 5 * 60_000);

/** `\\?\C:\x` → `C:\x`; `/c/Users/x` (Git Bash) → `C:\Users\x` on Windows. */
function normaliseForm(raw: string): string {
  let s = raw.trim();
  if (WIN) {
    s = s.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '');
    const msys = /^\/([A-Za-z])(\/.*)?$/.exec(s);
    if (msys) s = `${msys[1]!.toUpperCase()}:${(msys[2] ?? '/').replace(/\//g, '\\')}`;
  }
  return s;
}

/**
 * A path the filesystem is never asked about (review of 2026-11-10): a network path (\\host\share, //host/share) or a device
 * path (\\.\…), after `\\?\` forms are normalised. Paths here come from provider records, untrusted text a model chose (a
 * managed Claude or Codex turn's tool call reaches Live Activity too); looking one up would make this process open a
 * connection to that host, offering it the owner's Windows sign-in, or wait on it with the service's thread. Such a path is
 * named as written: not resolved, and placed in no working tree.
 */
export const remotePath = (p: string): boolean => WIN && /^[\\/]{2}/.test(p);

/** The canonical absolute form of a path that is already absolute (a network or device path as written, remotePath). */
export function canonicalPath(abs: string): string {
  return canonicalMemo.get(abs, () => {
    const form = path.resolve(normaliseForm(abs));
    const real = remotePath(form) ? form : realpathLenient(form);
    const trimmed = real.replace(/[\\/]+$/, '');
    // keep a drive root ("C:\") whole
    return trimmed.length <= 2 && WIN ? `${trimmed}\\` : trimmed || real;
  });
}

export type Validated = { ok: true; path: string } | { ok: false; why: string };

/**
 * Validate a path a provider named. A relative path resolves only against the folder its record ran in; without one it
 * stays unresolved rather than being guessed.
 */
export function validatePath(raw: unknown, cwd: string | undefined): Validated {
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false, why: 'no path recorded' };
  if (raw.length > MAX_PATH) return { ok: false, why: 'path too long to be a real file path' };
  const s = normaliseForm(raw);
  if (hasControl(s) || BAD.test(s.replace(/^[A-Za-z]:/, ''))) return { ok: false, why: 'not a valid path' };
  if (/^[a-z][a-z0-9+.-]+:\/\//i.test(s)) return { ok: false, why: 'a URL, not a file' };
  let abs: string;
  if (path.isAbsolute(s) && (!WIN || /^[A-Za-z]:[\\/]|^\\\\[^\\]/.test(s))) abs = s;
  else if (cwd && path.isAbsolute(cwd)) abs = path.resolve(normaliseForm(cwd), s);
  else return { ok: false, why: `relative path with no known folder: ${s.slice(0, 120)}` };
  return { ok: true, path: canonicalPath(abs) };
}

export function isInsideKey(rootKey: string, candidateKey: string): boolean {
  if (candidateKey === rootKey) return true;
  const sep = rootKey.endsWith('\\') || rootKey.endsWith('/') ? '' : path.sep;
  return candidateKey.startsWith(rootKey + sep) || (!WIN && candidateKey.startsWith(`${rootKey}/`));
}

/** Read a linked worktree's `.git` file: `gitdir: <path>`; its `commondir` names the repository's shared folder. */
function linkedRepo(dir: string): string | undefined {
  try {
    const text = fs.readFileSync(path.join(dir, '.git'), 'utf8').slice(0, 4096);
    const m = /^gitdir:\s*(.+)$/m.exec(text);
    if (!m) return undefined;
    const gitdir = path.resolve(dir, m[1]!.trim());
    let common = gitdir;
    try {
      const c = fs.readFileSync(path.join(gitdir, 'commondir'), 'utf8').slice(0, 1024).trim();
      if (c) common = path.resolve(gitdir, c);
    } catch {
      // a submodule's gitdir has no commondir: it is its own repository
    }
    return canonicalPath(common);
  } catch {
    return undefined;
  }
}

/** The working tree a canonical path lies in, found by walking up to the nearest `.git`. Undefined outside any repository,
 * and for a network or device path, which is never looked into (remotePath). */
export function worktreeOf(canonical: string, isDir = false): ActivityWorktree | undefined {
  if (remotePath(canonical)) return undefined;
  const start = isDir ? canonical : path.dirname(canonical);
  return worktreeMemo.get(pathKey(start), () => {
    let dir = start;
    for (let i = 0; i < 64; i++) {
      let st: fs.Stats | undefined;
      try {
        st = fs.statSync(path.join(dir, '.git'));
      } catch {
        st = undefined;
      }
      if (st?.isDirectory()) return { root: dir, kind: 'main', repo: canonicalPath(path.join(dir, '.git')) };
      if (st?.isFile()) {
        const repo = linkedRepo(dir);
        return { root: dir, kind: 'linked', ...(repo ? { repo } : {}) };
      }
      const parent = path.dirname(dir);
      if (parent === dir) return undefined;
      dir = parent;
    }
    return undefined;
  });
}

export interface ProjectRoots {
  /** Canonical root key → project. */
  roots: Array<{ key: string; root: string; projectId: string; repo?: string }>;
  vaultKey?: string;
  vaultRoot?: string;
}

/** Canonical project folders (and their repositories), recomputed when the project list changes. */
export function projectRoots(projects: Project[], vaultPath: string | null): ProjectRoots {
  const roots: ProjectRoots['roots'] = [];
  for (const p of projects) {
    if (!p.rootPath || p.archived) continue;
    const root = canonicalPath(p.rootPath);
    const wt = worktreeOf(root, true);
    // a repository counts only when it is rooted at the project folder (the discovery rule): a parent folder's repository is not this project's
    roots.push({ key: pathKey(root), root, projectId: p.id, ...(wt && pathKey(wt.root) === pathKey(root) && wt.repo ? { repo: pathKey(wt.repo) } : {}) });
  }
  roots.sort((a, b) => b.key.length - a.key.length);
  const vaultRoot = vaultPath ? canonicalPath(vaultPath) : undefined;
  return { roots, ...(vaultRoot ? { vaultRoot, vaultKey: pathKey(vaultRoot) } : {}) };
}

/**
 * Agentic OS's own attribution of a path to a project: inside the project's folder (longest wins), or inside another
 * worktree of the repository rooted there. A path elsewhere belongs to no project.
 */
export function projectOf(canonical: string, worktree: ActivityWorktree | undefined, pr: ProjectRoots): string | undefined {
  const key = pathKey(canonical);
  for (const r of pr.roots) if (isInsideKey(r.key, key)) return r.projectId;
  if (worktree?.repo) {
    const repo = pathKey(worktree.repo);
    return pr.roots.find((r) => r.repo === repo)?.projectId;
  }
  return undefined;
}

/** A file or folder target from a provider's path: validated, canonical, placed in its worktree and project. */
export function fileTarget(raw: unknown, cwd: string | undefined, pr: ProjectRoots, kind: 'file' | 'directory' = 'file'): ActivityTarget {
  const v = validatePath(raw, cwd);
  if (!v.ok) return { kind, unresolved: v.why };
  const wt = worktreeOf(v.path, kind === 'directory');
  const rel = wt ? path.relative(wt.root, v.path).split(path.sep).join('/') : undefined;
  const projectId = projectOf(v.path, wt, pr);
  return {
    kind,
    path: v.path,
    ...(rel !== undefined && !climbsOut(rel) ? { rel: rel || '.' } : {}),
    ...(wt ? { worktree: wt } : {}),
    ...(projectId ? { projectId } : {}),
    ...(looksLikeSecretPath(v.path) || /[\\/]\.claude[\\/](\.credentials\.json|sessions[\\/].*\.key)$/i.test(v.path) || /[\\/]\.codex[\\/]auth\.json$/i.test(v.path) ? { sensitive: true } : {}),
  };
}

/** For tests: forget cached paths and worktrees (fixtures create and remove them quickly). */
export function resetPathMemos(): void {
  canonicalMemo.clear();
  worktreeMemo.clear();
}
