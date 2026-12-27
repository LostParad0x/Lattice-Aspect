import fs from 'node:fs';
import path from 'node:path';

/**
 * Filesystem scoping. Every path the service reads or writes on behalf of the client
 * must resolve (after symlink resolution) inside one of the configured roots.
 */

export class PathScopeError extends Error {
  readonly code = 'PATH_OUT_OF_SCOPE';
  constructor(message: string) {
    super(message);
  }
}

/** A path as compared: resolved, with no trailing separator, in lower case on Windows. A root keeps its separator (S1,
 * 2026-11-20): "C:" alone is the working folder on drive C, not the drive, so a root cut to it held nothing on its drive. */
function normalizeForCompare(p: string): string {
  const abs = path.resolve(p);
  const n = abs === path.parse(abs).root ? abs : abs.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? n.toLowerCase() : n;
}

/**
 * Whether a path.relative result climbs out of the folder it was taken from: ".." itself, or ".." and a separator. A
 * child whose name only starts with two dots, such as "..foo", is inside (S2, 2026-11-20). Windows takes either separator.
 */
export function climbsOut(rel: string, win32 = process.platform === 'win32'): boolean {
  return rel === '..' || rel.startsWith('../') || (win32 && rel.startsWith('..\\'));
}

export function isInside(root: string, candidate: string): boolean {
  const r = normalizeForCompare(root);
  const c = normalizeForCompare(candidate);
  if (c === r) return true;
  const rel = path.relative(r, c);
  return rel !== '' && !climbsOut(rel) && !path.isAbsolute(rel);
}

/** How many links in a row realpathLenient follows by their written targets before it answers with the path as it stands. */
const MAX_LINK_HOPS = 32;

/**
 * The real path of the deepest ancestor that is there, and the remaining segments after it. Rejects symlink escapes.
 * Each step is looked at with lstat, so a link counts as there even when what it points to is not (S3, 2026-11-20): a
 * dangling link or junction answers with where it points (its written target, against its own folder) and the remaining
 * segments, so the callers' isInside decides on where a write through it would land, never on where the link itself
 * sits. A path with no link in the way answers as before. A chain of links that never resolves (a loop) is followed
 * MAX_LINK_HOPS times and then answered as it stands; nothing can be read or written through it.
 */
export function realpathLenient(p: string): string {
  return realpathFrom(path.resolve(p), 0);
}

function realpathFrom(abs: string, hops: number): string {
  let cur = abs;
  const rest: string[] = [];
  let entry: fs.Stats | undefined;
  for (;;) {
    try { entry = fs.lstatSync(cur, { throwIfNoEntry: false }); } catch { entry = undefined; }
    if (entry) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    rest.unshift(path.basename(cur));
    cur = parent;
  }
  let real = cur;
  try {
    real = fs.realpathSync.native(cur);
  } catch {
    real = cur;
    const target = entry?.isSymbolicLink() && hops < MAX_LINK_HOPS ? linkTarget(cur) : undefined;
    if (target !== undefined) return realpathFrom(rest.length ? path.join(target, ...rest) : target, hops + 1);
  }
  return rest.length ? path.join(real, ...rest) : real;
}

/** A link's written target as an absolute path, read without following it; Windows' "\\?\" prefix before a drive is dropped. */
function linkTarget(link: string): string | undefined {
  try {
    const written = fs.readlinkSync(link).replace(/^\\\\\?\\(?=[A-Za-z]:)/, '');
    return path.resolve(path.dirname(link), written);
  } catch {
    return undefined;
  }
}

/**
 * Resolve `candidate` and verify it lives under one of `roots` (after symlink resolution).
 * Returns the resolved absolute path. Throws PathScopeError otherwise. The path as written must lie in a root before the
 * filesystem is asked anything about it (review of 2026-11-10): a network path (\\host\share) or another drive is refused
 * without being looked up, so naming one never makes this process open a connection to that host or wait on it.
 */
export function resolveInRoots(candidate: string, roots: string[]): string {
  if (typeof candidate !== 'string' || candidate.length === 0) throw new PathScopeError('Empty path');
  if (candidate.includes('\0')) throw new PathScopeError('Invalid path');
  const abs = path.resolve(candidate);
  const within = roots.filter((root) => isInside(root, abs));
  if (!within.length) throw new PathScopeError(`Path is outside the configured roots: ${abs}`);
  const real = realpathLenient(abs);
  for (const root of within) {
    const rootReal = realpathLenient(root);
    if (isInside(rootReal, real)) return real;
  }
  throw new PathScopeError(`Path is outside the configured roots: ${abs}`);
}

/** Resolve a relative path under a specific root (e.g. a vault-relative note path). As resolveInRoots, the path as written
 * must lie under the root before anything is looked up: a drive-relative "Z:x" never reaches drive Z. */
export function resolveUnderRoot(root: string, relative: string): string {
  if (typeof relative !== 'string') throw new PathScopeError('Invalid path');
  if (relative.includes('\0')) throw new PathScopeError('Invalid path');
  if (path.isAbsolute(relative)) throw new PathScopeError('Expected a relative path');
  const abs = path.resolve(root, relative);
  if (!isInside(root, abs)) throw new PathScopeError(`Path escapes root: ${relative}`);
  const real = realpathLenient(abs);
  const rootReal = realpathLenient(root);
  if (!isInside(rootReal, real) || !isInside(root, abs)) throw new PathScopeError(`Path escapes root: ${relative}`);
  return real;
}

export const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,160}$/;
export const SAFE_NAMESPACE_RE = /^[a-z0-9][a-z0-9._-]{0,119}$/i;

export function isSafeId(id: unknown): id is string {
  return typeof id === 'string' && SAFE_ID_RE.test(id);
}

/** Ids that become file names must be plain tokens. Throws a 400-class error otherwise. */
export function assertSafeId(id: unknown, what = 'id'): string {
  if (!isSafeId(id)) throw Object.assign(new Error(`Invalid ${what}`), { code: 'BAD_REQUEST' });
  return id;
}

export function assertSafeNamespace(ns: unknown): string {
  if (typeof ns !== 'string' || !SAFE_NAMESPACE_RE.test(ns) || ns.includes('..')) throw Object.assign(new Error('Invalid graph namespace'), { code: 'BAD_REQUEST' });
  return ns;
}

export function toRelative(root: string, abs: string): string {
  return path.relative(root, abs).split(path.sep).join('/');
}

export interface WalkOptions {
  maxFiles?: number;
  extensions?: string[];
  ignoreDirs?: string[];
  followSymlinks?: boolean; // default false: symlinked dirs are skipped
}

/** Walk a directory tree without following symlinks (so a linked dir can't escape the root). */
export function walkFiles(root: string, opts: WalkOptions = {}): string[] {
  const maxFiles = opts.maxFiles ?? 20000;
  const exts = opts.extensions?.map((e) => e.toLowerCase());
  const ignore = new Set((opts.ignoreDirs ?? ['.git', 'node_modules', '.obsidian', '.trash', 'dist', '.vite']).map((d) => d.toLowerCase()));
  const out: string[] = [];
  const stack: string[] = [root];
  while (stack.length && out.length < maxFiles) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink() && !opts.followSymlinks) continue;
      if (ent.isDirectory()) {
        if (ignore.has(ent.name.toLowerCase())) continue;
        stack.push(full);
      } else if (ent.isFile()) {
        if (exts && !exts.includes(path.extname(ent.name).toLowerCase())) continue;
        out.push(full);
        if (out.length >= maxFiles) break;
      }
    }
  }
  return out.sort();
}

export const SECRET_FILE_PATTERNS: RegExp[] = [
  /(^|[\\/])(?:\.terraformrc|terraform\.rc|terraform\.tfstate(?:\.backup)?|service-account\.json|gcp-sa-key\.json|firebase-adminsdk(?:[^\\/]*)\.json|wp-config\.php|\.vault-token|\.yarnrc\.yml|secring\.gpg|kubeconfig|appsettings\.Production\.json|local\.settings\.json|token\.json)$/i,
  /(^|[\\/])AuthKey_[^\\/]+\.p8$/i,
  /\.ovpn$/i,
  /\.env$/i,
  /(^|[\\/])(?:\.pgpass|\.my\.cnf|\.s3cfg|\.boto|\.dockercfg|\.htpasswd)$/i,
  /(^|[\\/])\.(?:kube|docker)[\\/]config(?:\.json)?$/i,
  /\.(?:jks|keystore|kdbx)$/i,
  /(^|[\\/])\.env(\.|$)/i,
  /(^|[\\/])\.env$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /id_rsa/i,
  /id_ed25519/i,
  /(^|[\\/])secrets?\.(json|ya?ml|toml)$/i,
  /credentials?\.(json|ya?ml|toml)$/i,
  /\.npmrc$/i,
  /\.netrc$/i,
  /\.aws[\\/]credentials$/i,
  /(^|[\\/])(?:\.git-credentials|[._]netrc|\.envrc|auth\.json|\.pypirc)$/i,
  /(^|[\\/])\.ssh(?:[\\/]|$)/i,
  /(^|[\\/])id_(?:ecdsa|dsa)(?:\.|$)/i,
  /\.(?:ppk|tfvars)(?:\.json)?$/i,
];

export function looksLikeSecretPath(p: string): boolean {
  return SECRET_FILE_PATTERNS.some((re) => re.test(p));
}

/**
 * SECRET_FILE_PATTERNS as globs under a folder, as far as a glob can say them (2026-11-10: Grok's Read(...) denies inside
 * the vault folder it may read directly, grok.ts). Every pattern above has at least one glob here, each glob's smallest
 * match is a path the patterns refuse, and none ends in a note's extension; ".env*" is the one wider than its pattern.
 * A leading "*" does not match a dot-file in a glob, so those are also named with their dot (".npmrc", ".netrc").
 * Written in lower case: whether a runtime matches them without regard to case is its own.
 */
export const SECRET_FILE_GLOBS: readonly string[] = [
  '**/.env*', '**/*.env', '**/*.kdbx', '**/*.jks', '**/*.keystore', '**/*.pem', '**/*.key', '**/*.p12', '**/*.pfx', '**/AuthKey_*.p8',
  '**/*.ppk', '**/*.ppk.json', '**/*.ovpn', '**/*.tfvars', '**/*.tfvars.json', '**/*id_rsa*', '**/*id_ed25519*', '**/id_ecdsa', '**/id_ecdsa.*',
  '**/id_dsa', '**/id_dsa.*', '**/.ssh/**', '**/secret*.json', '**/secret*.yaml', '**/secret*.yml', '**/secret*.toml', '**/*credential*.json',
  '**/*credential*.yaml', '**/*credential*.yml', '**/*credential*.toml', '**/.npmrc', '**/*.npmrc', '**/.netrc', '**/*.netrc', '**/_netrc', '**/.aws/credentials',
  '**/.kube/config', '**/.kube/config.json', '**/.docker/config', '**/.docker/config.json', '**/.terraformrc', '**/terraform.rc',
  '**/terraform.tfstate', '**/terraform.tfstate.backup', '**/service-account.json', '**/gcp-sa-key.json', '**/firebase-adminsdk*.json',
  '**/wp-config.php', '**/.vault-token', '**/.yarnrc.yml', '**/secring.gpg', '**/kubeconfig', '**/appsettings.Production.json',
  '**/local.settings.json', '**/token.json', '**/.pgpass', '**/.my.cnf', '**/.s3cfg', '**/.boto', '**/.dockercfg', '**/.htpasswd',
  '**/.git-credentials', '**/auth.json', '**/.pypirc',
];
