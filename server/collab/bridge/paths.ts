import path from 'node:path';
import type { PathCollision, PathRefusal } from '../../../shared/collab/bridge.js';
import { relSegments } from '../../files/service.js';
import { isInside, looksLikeSecretPath } from '../../lib/paths.js';
import type { FsPort } from './ports.js';

/**
 * The shape of a Windows 8.3 short name: one to six characters, "~" and digits, at most eight before an extension of up
 * to three ("GIT~1" for ".git", "SECRET~1.JSO"). It is a second name for another file, so a path from another person's
 * computer never uses one here. The app's own file service does not refuse this shape as text (a person may open their
 * own "report~1.txt"); it refuses by the real path, and so does the bridge, after this check.
 */
const SHORT_NAME_RE = /^(?=[^.]{3,8}(?:\.|$))[^.~]{1,6}~[0-9]{1,6}(?:\.[^.]{1,3})?$/;

/**
 * Project-relative paths at the execution boundary (BRIEF 8.3, A10). Every path a project names is checked as text
 * first, then walked component by component inside the chosen checkout root before any file is touched, and walked
 * again just before each write.
 *
 * The text rules are the Explorer's own: FileService's `relSegments` (no dot, device or reserved segments, no characters
 * Windows refuses, no trailing dot or space, at most 1024 characters) is the final gate, and `.git` and credential-like
 * paths are refused the way FileService's `blockedReason` refuses them (`looksLikeSecretPath`). The checks above that
 * gate only name the reason for the page; a path they let through still has to pass `relSegments`, so the two cannot
 * drift apart in what they allow.
 *
 * Names are judged twice: as text, and again on the real path of what the walk reaches (fs.realpath of the deepest
 * component that exists, plus the segments not there yet). The real path is the file system's own spelling, so no second
 * name for a refused file gets past the second judgement: not a Windows 8.3 short name ("GIT~1" for ".git"), not another
 * letter case or Unicode normalisation, not a link or junction inside the root. Short names are also refused as text,
 * since a path from a peer has no reason to use one.
 *
 * What remains after the walk: a folder in the path can be swapped for a link or junction between the last walk and the
 * rename that installs a file. The bridge narrows that window by walking again immediately before each write and by
 * checking the real path of the written file afterwards (`verifyWritten`). Closing it fully needs opening each component
 * relative to its parent without following links (openat with O_NOFOLLOW), which Node does not offer. The bridge itself
 * only ever creates regular files and folders, so a peer cannot plant a link through it; a link has to come from a local
 * program, which already runs with the person's own rights.
 */

const MAX_SEGMENT = 255;
const MAX_PATH = 1024;
// Windows' device names, with the console and clock names relSegments does not list, and any extension after them.
const RESERVED_RE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)(\..*)?$/i;
const WINDOWS_BAD_RE = /[<>:"|?*\p{Cc}]/u;

export type PathCheck = { ok: true; path: string; segments: string[] } | { ok: false; reason: PathRefusal };

/** Checks a project-relative path as text, before anything is looked up on disk. */
export function checkProjectPath(rel: unknown): PathCheck {
  if (typeof rel !== 'string' || rel.length === 0) return { ok: false, reason: 'empty' };
  if (rel.length > MAX_PATH) return { ok: false, reason: 'too-long' };
  if (/^[\\/]{2}/.test(rel)) return { ok: false, reason: 'unc-or-device' };
  if (/^[A-Za-z]:/.test(rel)) return { ok: false, reason: 'drive' };
  if (rel.startsWith('/') || rel.startsWith('\\')) return { ok: false, reason: 'absolute' };
  if (rel.includes('\\')) return { ok: false, reason: 'backslash' };
  const segments = rel.split('/');
  for (const s of segments) {
    if (s === '..') return { ok: false, reason: 'traversal' };
    if (s === '' || s === '.') return { ok: false, reason: 'invalid-name' };
    if (s.length > MAX_SEGMENT) return { ok: false, reason: 'too-long' };
    if (WINDOWS_BAD_RE.test(s)) return { ok: false, reason: 'invalid-character' };
    if (/[. ]$/.test(s)) return { ok: false, reason: 'trailing-dot-or-space' };
    if (RESERVED_RE.test(s)) return { ok: false, reason: 'reserved-name' };
    if (SHORT_NAME_RE.test(s)) return { ok: false, reason: 'short-name' };
  }
  try { relSegments(rel); } catch { return { ok: false, reason: 'invalid-name' }; }
  const blocked = blockedReason(segments, rel);
  if (blocked) return { ok: false, reason: blocked };
  return { ok: true, path: rel, segments };
}

/** FileService's refusals for a path inside a root: Git internals and credential-like files. */
function blockedReason(segments: string[], rel: string): PathRefusal | null {
  if (segments.some((s) => s.toLowerCase() === '.git')) return 'git-internals';
  if (looksLikeSecretPath(rel)) return 'credentials';
  return null;
}

/** The name two paths are compared by: Unicode NFC, and lower case on a file system that ignores case. */
export function pathKey(p: string, caseInsensitive: boolean): string {
  const n = p.normalize('NFC');
  return caseInsensitive ? n.toLowerCase() : n;
}

/** Mapped paths that one folder would hold as one file. */
export function mappingCollisions(paths: string[], caseInsensitive: boolean): PathCollision[] {
  const byKey = new Map<string, string[]>();
  for (const p of paths) {
    // Folders collide too: "Docs/a.md" and "docs/b.md" name one folder in two spellings.
    const segs = p.split('/');
    for (let i = 1; i <= segs.length; i++) {
      const prefix = segs.slice(0, i).join('/');
      const key = pathKey(prefix, caseInsensitive);
      const list = byKey.get(key) ?? [];
      if (!list.includes(prefix)) list.push(prefix);
      byKey.set(key, list);
    }
  }
  const out: PathCollision[] = [];
  for (const p of paths) {
    const segs = p.split('/');
    for (let i = 1; i <= segs.length; i++) {
      const prefix = segs.slice(0, i).join('/');
      const other = byKey.get(pathKey(prefix, caseInsensitive))!.find((x) => x !== prefix);
      if (other) { out.push({ path: p, with: other, onDisk: false }); break; }
    }
  }
  return out;
}

/**
 * Whether the folder's file system ignores case: the root's own path is looked up with one letter's case swapped, and
 * the two are compared by file identity. With no letter to swap, the platform's usual answer is used.
 */
export async function detectCaseInsensitive(fsp: FsPort, rootReal: string): Promise<boolean> {
  const fallback = process.platform === 'win32' || process.platform === 'darwin';
  const parts = rootReal.split(path.sep);
  for (let i = parts.length - 1; i > 0; i--) {
    const part = parts[i]!;
    const at = [...part].findIndex((c) => c.toLowerCase() !== c.toUpperCase());
    if (at < 0) continue;
    const chars = [...part];
    const c = chars[at]!;
    chars[at] = c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase();
    const swapped = [...parts.slice(0, i), chars.join(''), ...parts.slice(i + 1)].join(path.sep);
    try {
      const [a, b] = await Promise.all([fsp.stat(rootReal), fsp.stat(swapped)]);
      return a.ino === b.ino && a.dev === b.dev;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      return fallback;
    }
  }
  return fallback;
}

export interface ResolveContext {
  fsp: FsPort;
  /** The root's real path, taken when the bridge started. */
  rootReal: string;
  caseInsensitive: boolean;
  /** Folders inside the root that are never bridged (the bridge's own state, when the caller put it there). */
  excluded: string[];
  /** Directory listings already read in this pass, so a rescan reads each folder once. */
  listings?: Map<string, string[]>;
}

export type Resolved =
  /**
   * `abs` is the path to act on: through the links of folders in the path, but never through a link at the end, so a
   * delete or a rename acts on a link itself. `real` is where it leads (equal to `abs` unless the last component is a link).
   */
  | { ok: true; abs: string; real: string; exists: boolean; link: boolean }
  | { ok: false; reason: PathRefusal; detail: string | null };

const isMissing = (error: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');

async function listing(ctx: ResolveContext, dir: string): Promise<string[]> {
  const cached = ctx.listings?.get(dir);
  if (cached) return cached;
  const names = (await ctx.fsp.readdir(dir)).map((e) => e.name);
  ctx.listings?.set(dir, names);
  return names;
}

/** A name in `dir` that one folder would treat as `name` but is spelled differently, or null. */
async function spelledDifferently(ctx: ResolveContext, dir: string, name: string): Promise<string | null> {
  const names = await listing(ctx, dir);
  if (names.includes(name)) return null;
  const key = pathKey(name, ctx.caseInsensitive);
  return names.find((n) => pathKey(n, ctx.caseInsensitive) === key) ?? null;
}

/**
 * Walks a checked path inside the root, one component at a time, without following a link until it has been judged: a
 * link or junction must lead to a place inside the root; a folder in the path must be a folder; the last component must
 * be a regular file (or a link to one inside the root) or not there yet; and no component may exist on disk under another
 * spelling (case or Unicode normalisation), which would make one write land on another file. Then the names are judged
 * again on the real path (see the top of this file), whether or not the last component exists.
 */
export async function resolveInRoot(ctx: ResolveContext, segments: string[]): Promise<Resolved> {
  let cur = ctx.rootReal;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const last = i === segments.length - 1;
    const next = path.join(cur, seg);
    let st;
    try { st = await ctx.fsp.lstat(next); } catch (error) {
      if (!isMissing(error)) throw error;
      // Not there yet: whatever follows is created under `cur`, which has been judged. Another spelling already in `cur`
      // would receive the write on a file system that ignores case or normalisation.
      const other = await spelledDifferently(ctx, cur, seg).catch(() => null);
      if (other) return { ok: false, reason: 'case-collision', detail: other };
      let deepReal: string;
      try { deepReal = await ctx.fsp.realpath(cur); } catch { return { ok: false, reason: 'escapes-root', detail: 'A folder in the path changed while it was looked at.' }; }
      const abs = path.join(deepReal, ...segments.slice(i));
      return judged(ctx, abs) ?? { ok: true, abs, real: abs, exists: false, link: false };
    }
    if (ctx.caseInsensitive || seg !== seg.normalize('NFC')) {
      const other = await spelledDifferently(ctx, cur, seg);
      if (other) return { ok: false, reason: 'case-collision', detail: other };
    }
    if (st.isSymbolicLink()) {
      let target: string;
      try { target = await ctx.fsp.realpath(next); } catch { return { ok: false, reason: 'escapes-root', detail: 'The link leads nowhere.' }; }
      if (!isInside(ctx.rootReal, target)) return { ok: false, reason: 'escapes-root', detail: null };
      let tst;
      try { tst = await ctx.fsp.stat(target); } catch { return { ok: false, reason: 'escapes-root', detail: 'The link leads nowhere.' }; }
      if (!last && !tst.isDirectory()) return { ok: false, reason: 'not-a-directory', detail: null };
      if (last && tst.isDirectory()) return { ok: false, reason: 'is-a-directory', detail: null };
      if (last && !tst.isFile()) return { ok: false, reason: 'not-a-file', detail: null };
      if (last) {
        // A link at the end: judged by its own name and by where it leads, and acted on as the link itself.
        let parentReal: string;
        try { parentReal = await ctx.fsp.realpath(cur); } catch { return { ok: false, reason: 'escapes-root', detail: null }; }
        const abs = path.join(parentReal, seg);
        return judged(ctx, abs) ?? judged(ctx, target) ?? { ok: true, abs, real: target, exists: true, link: true };
      }
      cur = target;
    } else {
      if (!last && !st.isDirectory()) return { ok: false, reason: 'not-a-directory', detail: null };
      if (last && st.isDirectory()) return { ok: false, reason: 'is-a-directory', detail: null };
      if (last && !st.isFile()) return { ok: false, reason: 'not-a-file', detail: null };
      cur = next;
    }
  }
  let real: string;
  try { real = await ctx.fsp.realpath(cur); } catch { return { ok: false, reason: 'escapes-root', detail: 'The file changed while it was looked at.' }; }
  return judged(ctx, real) ?? { ok: true, abs: real, real, exists: true, link: false };
}

/** The second judgement, on a real path: inside the root, not Git internals, not credential-like, not the bridge's data. */
function judged(ctx: ResolveContext, real: string): Resolved | null {
  if (!isInside(ctx.rootReal, real)) return { ok: false, reason: 'escapes-root', detail: null };
  const rel = path.relative(ctx.rootReal, real).split(path.sep).filter(Boolean);
  const blocked = blockedReason(rel, rel.join('/'));
  if (blocked) return { ok: false, reason: blocked, detail: null };
  if (ctx.excluded.some((dir) => isInside(dir, real))) return { ok: false, reason: 'bridge-data', detail: null };
  return null;
}

/**
 * Creates the folders above a file one level at a time, never through a link: a missing level is created with a
 * single-level mkdir and looked at again, and must be a plain folder; a level that already exists must be a plain folder
 * or a link that leads inside the root. A link put in place of a level the bridge is creating is refused, not followed.
 */
export async function ensureFolders(ctx: ResolveContext, dir: string): Promise<Resolved | null> {
  if (!isInside(ctx.rootReal, dir)) return { ok: false, reason: 'escapes-root', detail: null };
  const rel = path.relative(ctx.rootReal, dir).split(path.sep).filter(Boolean);
  let cur = ctx.rootReal;
  for (const seg of rel) {
    const next = path.join(cur, seg);
    let st;
    try { st = await ctx.fsp.lstat(next); } catch (error) {
      if (!isMissing(error)) throw error;
      try { await ctx.fsp.mkdirOne(next); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
      st = await ctx.fsp.lstat(next);
      if (st.isSymbolicLink() || !st.isDirectory()) return { ok: false, reason: 'escapes-root', detail: 'A link appeared where the bridge was creating a folder.' };
      cur = next;
      continue;
    }
    if (st.isSymbolicLink()) {
      let target: string;
      try { target = await ctx.fsp.realpath(next); } catch { return { ok: false, reason: 'escapes-root', detail: 'The link leads nowhere.' }; }
      if (!isInside(ctx.rootReal, target)) return { ok: false, reason: 'escapes-root', detail: null };
      cur = target;
    } else if (!st.isDirectory()) return { ok: false, reason: 'not-a-directory', detail: null };
    else cur = next;
  }
  return null;
}

/** After a write: the file's real path must still be inside the root (the narrowed race described above). */
export async function verifyWritten(ctx: ResolveContext, abs: string): Promise<boolean> {
  try { return isInside(ctx.rootReal, await ctx.fsp.realpath(abs)); } catch { return false; }
}
