import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type HeadlessHostAllowlistErrorCode =
  | 'EMPTY_ALLOWLIST'
  | 'INVALID_PATH'
  | 'RELATIVE_PATH'
  | 'PATH_TRAVERSAL'
  | 'PATH_OUTSIDE_ALLOWED_ROOTS'
  | 'SYMLINK_ESCAPE'
  | 'FORBIDDEN_GIT_HOOKS'
  | 'FORBIDDEN_VAULT_PATH'
  | 'FORBIDDEN_SSH_PATH'
  | 'FORBIDDEN_SECRET_PATH'
  | 'AMBIENT_SECRET_FORWARDING_FORBIDDEN';

export class HeadlessHostAllowlistError extends Error {
  readonly code: HeadlessHostAllowlistErrorCode;

  constructor(code: HeadlessHostAllowlistErrorCode, message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'HeadlessHostAllowlistError';
    this.code = code;
  }
}

export type HeadlessRemotePlatform = 'linux' | 'darwin' | 'win32';

export interface AllowedRootsOptions {
  /** Explicit Obsidian Vault roots that must never be accessed by a headless execution host. */
  readonly vaultPaths?: readonly string[];
  /** Override home directory (defaults to `os.homedir()`) for `~/.ssh` enforcement in tests. */
  readonly homeDir?: string;
  /** Additional host paths explicitly excluded even if nested under an allowed root. */
  readonly extraDeniedPaths?: readonly string[];
  /**
   * Explicit target platform of the remote headless host (`'linux' | 'darwin' | 'win32'`).
   * When set and differing from local `process.platform` (or when `skipLocalFsCheck` is true),
   * coordinator-side validation uses platform-native lexical normalization (`path.posix` or `path.win32`)
   * without calling local `path.resolve`/`fs.realpathSync` or assuming local existence.
   * The remote host ALWAYS enforces real OS `realpath` + containment at execution time.
   */
  readonly remotePlatform?: HeadlessRemotePlatform;
  /** Force pure lexical containment checks without touching the local filesystem (used for cross-OS remote path checks). */
  readonly skipLocalFsCheck?: boolean;
}

export interface MountForwardingSpec {
  readonly source?: string;
  readonly target?: string;
  readonly kind?: string;
}

export interface AmbientSecretForwardingObject {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly mounts?: readonly (string | MountForwardingSpec)[];
  readonly mountAmbientVault?: boolean;
  readonly mountAmbientSsh?: boolean;
  readonly mountSecretStore?: boolean;
  readonly vaultPaths?: readonly string[];
  readonly homeDir?: string;
}

export type AmbientSecretForwardingInput =
  | Readonly<Record<string, string | undefined>>
  | AmbientSecretForwardingObject;

const MAX_LINK_HOPS = 32;

const FORBIDDEN_SECRET_BASENAME_PATTERNS: readonly RegExp[] = [
  /^page\.key$/i,
  /^.*-key\.json$/i,
  /^\.?credentials\.json$/i,
  /^\.env(?:\..+)?$/i,
  /^auth\.json$/i,
  /^id_(?:rsa|ed25519|ecdsa|dsa)(?:\..+)?$/i,
  /^\.git-credentials$/i,
  /^\.netrc$/i,
  /^\.npmrc$/i,
];

/**
 * Strict explicit allowlist of safe OS/locale environment variables inherited from the
 * headless host's own process environment when spawning child tasks (Orion Section 19).
 * Never uses a denylist: every variable not explicitly listed here is stripped.
 */
export const HEADLESS_HOST_BASE_ENV_ALLOWLIST = [
  'PATH',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'TEMP',
  'TMP',
  'HOME',
  'USERPROFILE',
  'LANG',
  'LC_ALL',
  'TERM',
  'TZ',
  'NO_COLOR',
  'FORCE_COLOR',
] as const;

/**
 * Strictly scoped task-safe environment variables a caller may pass in a task request.
 * Callers can NEVER override OS executable/system resolution variables (`PATH`, `COMSPEC`,
 * `SYSTEMROOT`, `WINDIR`, `HOME`, `USERPROFILE`, `TEMP`, `TMP`), inject runtime hooks
 * (`NODE_OPTIONS`, `NODE_EXTRA_CA_CERTS`, `LD_PRELOAD`, `DYLD_INSERT_LIBRARIES`,
 * `ELECTRON_RUN_AS_NODE`), forward provider credentials, or pass arbitrary unlisted keys.
 */
export const HEADLESS_HOST_TASK_SAFE_ENV_ALLOWLIST = [
  'LANG',
  'LC_ALL',
  'TERM',
  'TZ',
  'NO_COLOR',
  'FORCE_COLOR',
  'CI',
  'NODE_ENV',
] as const;

const BASE_ENV_ALLOWLIST_SET = new Set<string>(HEADLESS_HOST_BASE_ENV_ALLOWLIST);
const TASK_SAFE_ENV_ALLOWLIST_SET = new Set<string>(HEADLESS_HOST_TASK_SAFE_ENV_ALLOWLIST);
const ALL_SAFE_ENV_ALLOWLIST_SET = new Set<string>([
  ...HEADLESS_HOST_BASE_ENV_ALLOWLIST,
  ...HEADLESS_HOST_TASK_SAFE_ENV_ALLOWLIST,
]);

export function isAllowedHeadlessBaseEnvKey(key: string): boolean {
  return typeof key === 'string' && key.length > 0 && BASE_ENV_ALLOWLIST_SET.has(key.toUpperCase());
}

export function isAllowedHeadlessTaskEnvKey(key: string): boolean {
  return typeof key === 'string' && key.length > 0 && TASK_SAFE_ENV_ALLOWLIST_SET.has(key.toUpperCase());
}

export function isAllowedHeadlessEnvKey(key: string): boolean {
  return typeof key === 'string' && key.length > 0 && ALL_SAFE_ENV_ALLOWLIST_SET.has(key.toUpperCase());
}

const FORBIDDEN_MOUNT_KIND_RE = /(?:vault|ssh|secret[_-]?store|credential)/i;

function fail(code: HeadlessHostAllowlistErrorCode, message: string, cause?: unknown): never {
  throw new HeadlessHostAllowlistError(code, message, cause);
}

function isNetworkOrDevicePath(raw: string): boolean {
  return raw.startsWith('\\\\') || raw.startsWith('//') || /^\\\\[?.]\\/.test(raw);
}

function splitSegments(p: string): string[] {
  return p.split(/[\\/]+/).filter(Boolean);
}

function hasRawTraversalSegment(raw: string): boolean {
  return splitSegments(raw).includes('..');
}

function localPlatform(): HeadlessRemotePlatform {
  if (process.platform === 'win32') return 'win32';
  if (process.platform === 'darwin') return 'darwin';
  return 'linux';
}

function effectivePlatform(opts?: AllowedRootsOptions): HeadlessRemotePlatform {
  return opts?.remotePlatform ?? localPlatform();
}

function isRemoteLexicalMode(opts?: AllowedRootsOptions): boolean {
  return Boolean(opts?.skipLocalFsCheck || (opts?.remotePlatform && opts.remotePlatform !== localPlatform()));
}

function isAbsoluteForPlatform(raw: string, plat: HeadlessRemotePlatform): boolean {
  if (plat === 'win32') {
    return /^[A-Za-z]:[\\/]/.test(raw);
  }
  return raw.startsWith('/') && !raw.startsWith('//') && !raw.includes('\\') && !/^[A-Za-z]:/.test(raw);
}

export function normalizeRemotePath(rawPath: string, remotePlatform: HeadlessRemotePlatform): string {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
    fail('INVALID_PATH', 'Remote path must be a non-empty absolute path.');
  }
  if (isNetworkOrDevicePath(rawPath)) {
    fail('INVALID_PATH', `Refusing network or device remote path: ${rawPath}`);
  }
  if (!isAbsoluteForPlatform(rawPath, remotePlatform)) {
    if (remotePlatform !== 'win32' && rawPath.includes('\\')) {
      fail('INVALID_PATH', `POSIX remote path must use forward slashes: ${rawPath}`);
    }
    fail('RELATIVE_PATH', `Remote path must be an absolute ${remotePlatform} path: ${rawPath}`);
  }
  if (hasRawTraversalSegment(rawPath)) {
    fail('PATH_TRAVERSAL', `Remote path must not contain traversal segments: ${rawPath}`);
  }
  if (remotePlatform === 'win32') {
    const norm = path.win32.normalize(rawPath);
    const root = path.win32.parse(norm).root;
    return norm === root ? norm : norm.replace(/[\\/]+$/, '');
  }
  const norm = path.posix.normalize(rawPath);
  return norm === '/' ? '/' : norm.replace(/\/+$/, '');
}

function normalizeForCompare(p: string): string {
  const abs = path.resolve(p);
  const root = path.parse(abs).root;
  const trimmed = abs === root ? abs : abs.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

function normalizeForComparePlatform(p: string, plat: HeadlessRemotePlatform, lexicalOnly: boolean): string {
  if (!lexicalOnly) return normalizeForCompare(p);
  const norm = plat === 'win32'
    ? (() => {
        const n = path.win32.normalize(p);
        const root = path.win32.parse(n).root;
        return n === root ? n : n.replace(/[\\/]+$/, '');
      })()
    : (() => {
        const n = path.posix.normalize(p);
        return n === '/' ? '/' : n.replace(/\/+$/, '');
      })();
  return plat === 'win32' ? norm.toLowerCase() : norm;
}

function climbsOut(rel: string, plat: HeadlessRemotePlatform = localPlatform()): boolean {
  return rel === '..' || rel.startsWith('../') || (plat === 'win32' && rel.startsWith('..\\'));
}

function isInsideOrEqual(root: string, candidate: string, opts?: AllowedRootsOptions): boolean {
  const plat = effectivePlatform(opts);
  const lexicalOnly = isRemoteLexicalMode(opts);
  const r = normalizeForComparePlatform(root, plat, lexicalOnly);
  const c = normalizeForComparePlatform(candidate, plat, lexicalOnly);
  if (c === r) return true;
  const pMod = lexicalOnly ? (plat === 'win32' ? path.win32 : path.posix) : path;
  const rel = pMod.relative(r, c);
  return rel !== '' && !climbsOut(rel, plat) && !pMod.isAbsolute(rel);
}

function readLinkTarget(linkPath: string): string | undefined {
  try {
    const written = fs.readlinkSync(linkPath).replace(/^\\\\\?\\(?=[A-Za-z]:)/, '');
    return path.resolve(path.dirname(linkPath), written);
  } catch {
    return undefined;
  }
}

/**
 * Resolves the real filesystem path via `fs.realpathSync`, walking up to the nearest existing ancestor
 * when the leaf path does not yet exist, and following dangling symlinks/junctions by target so escapes
 * through non-existent targets are still caught.
 */
export function resolveRealPathWalkingUp(targetPath: string, hops = 0): string {
  const abs = path.resolve(targetPath);
  let cur = abs;
  const remainder: string[] = [];
  let entry: fs.Stats | undefined;

  for (;;) {
    try {
      entry = fs.lstatSync(cur, { throwIfNoEntry: false });
    } catch {
      entry = undefined;
    }
    if (entry) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    remainder.unshift(path.basename(cur));
    cur = parent;
  }

  let real = cur;
  try {
    real = fs.realpathSync(cur);
  } catch {
    if (entry?.isSymbolicLink() && hops < MAX_LINK_HOPS) {
      const linkTarget = readLinkTarget(cur);
      if (linkTarget !== undefined) {
        const next = remainder.length > 0 ? path.join(linkTarget, ...remainder) : linkTarget;
        return resolveRealPathWalkingUp(next, hops + 1);
      }
    }
    real = cur;
  }

  return remainder.length > 0 ? path.join(real, ...remainder) : real;
}

function assertNotForbiddenPath(candidatePath: string, opts?: AllowedRootsOptions): void {
  const segs = splitSegments(candidatePath).map((s) => s.toLowerCase());

  // 1. Block `.git/hooks` (and anything nested under it) while still permitting normal git worktree roots.
  for (let i = 0; i < segs.length - 1; i++) {
    if (segs[i] === '.git' && segs[i + 1] === 'hooks') {
      fail('FORBIDDEN_GIT_HOOKS', `Refusing .git/hooks path: ${candidatePath}`);
    }
  }

  // 2. Block `~/.ssh` and any `.ssh` directory segment.
  if (segs.includes('.ssh')) {
    fail('FORBIDDEN_SSH_PATH', `Refusing SSH directory or key path: ${candidatePath}`);
  }
  // 2b. Block ambient credential directories (`.aws`, `.claude`, `.codex`, `.gnupg`, `.kube`, `.docker`, `.azure`, `.gemini`, `.config/gcloud`, `.config/gh`).
  const forbiddenCredDirs = new Set(['.aws', '.claude', '.codex', '.gnupg', '.kube', '.docker', '.azure', '.gemini']);
  if (segs.some((seg) => forbiddenCredDirs.has(seg))) {
    fail('FORBIDDEN_SECRET_PATH', `Refusing ambient credential directory path: ${candidatePath}`);
  }
  for (let i = 0; i < segs.length - 1; i++) {
    if (segs[i] === '.config' && (segs[i + 1] === 'gcloud' || segs[i + 1] === 'gh')) {
      fail('FORBIDDEN_SECRET_PATH', `Refusing ambient cloud/CLI credential directory path: ${candidatePath}`);
    }
  }
  const plat = effectivePlatform(opts);
  const lexicalOnly = isRemoteLexicalMode(opts);
  const pMod = lexicalOnly ? (plat === 'win32' ? path.win32 : path.posix) : path;
  const homeDir = lexicalOnly ? opts?.homeDir : (opts?.homeDir ?? os.homedir());
  if (homeDir && (!lexicalOnly || isAbsoluteForPlatform(homeDir, plat))) {
    const sshRaw = pMod.join(homeDir, '.ssh');
    const sshDir = lexicalOnly ? normalizeRemotePath(sshRaw, plat) : resolveRealPathWalkingUp(sshRaw);
    if (isInsideOrEqual(sshDir, candidatePath, opts)) {
      fail('FORBIDDEN_SSH_PATH', `Refusing ~/.ssh path: ${candidatePath}`);
    }
    for (const relCred of ['.aws', '.claude', '.codex', '.gnupg', '.kube', '.docker', '.azure', '.gemini', pMod.join('.config', 'gcloud'), pMod.join('.config', 'gh')]) {
      const credRaw = pMod.join(homeDir, relCred);
      const credDir = lexicalOnly ? normalizeRemotePath(credRaw, plat) : resolveRealPathWalkingUp(credRaw);
      if (isInsideOrEqual(credDir, candidatePath, opts)) {
        fail('FORBIDDEN_SECRET_PATH', `Refusing ambient credential directory path: ${candidatePath}`);
      }
    }
  }

  // 3. Block `SecretStore` path segments.
  if (segs.some((seg) => seg === 'secretstore' || seg === 'secret-store' || seg === 'secret_store')) {
    fail('FORBIDDEN_SECRET_PATH', `Refusing SecretStore path: ${candidatePath}`);
  }

  // 4. Block explicit secret filenames (`page.key`, `*-key.json`, `.credentials.json`, `.env`, `auth.json`, etc.).
  for (const seg of segs) {
    if (FORBIDDEN_SECRET_BASENAME_PATTERNS.some((re) => re.test(seg))) {
      fail('FORBIDDEN_SECRET_PATH', `Refusing secret or credential file path: ${candidatePath}`);
    }
  }

  // 5. Block ambient Obsidian Vault paths when configured.
  if (opts?.vaultPaths && opts.vaultPaths.length > 0) {
    for (const vaultPath of opts.vaultPaths) {
      if (typeof vaultPath !== 'string' || !vaultPath.trim()) continue;
      if (lexicalOnly && !isAbsoluteForPlatform(vaultPath, plat)) continue;
      const realVault = lexicalOnly ? normalizeRemotePath(vaultPath, plat) : resolveRealPathWalkingUp(vaultPath);
      if (isInsideOrEqual(realVault, candidatePath, opts) || isInsideOrEqual(vaultPath, candidatePath, opts)) {
        fail('FORBIDDEN_VAULT_PATH', `Refusing ambient Obsidian Vault path: ${candidatePath}`);
      }
    }
  }

  // 6. Block any extra explicitly denied paths.
  if (opts?.extraDeniedPaths && opts.extraDeniedPaths.length > 0) {
    for (const denied of opts.extraDeniedPaths) {
      if (typeof denied !== 'string' || !denied.trim()) continue;
      if (lexicalOnly && !isAbsoluteForPlatform(denied, plat)) continue;
      const realDenied = lexicalOnly ? normalizeRemotePath(denied, plat) : resolveRealPathWalkingUp(denied);
      if (isInsideOrEqual(realDenied, candidatePath, opts) || isInsideOrEqual(denied, candidatePath, opts)) {
        fail('FORBIDDEN_SECRET_PATH', `Refusing explicitly denied path: ${candidatePath}`);
      }
    }
  }
}

/**
 * Validates and normalizes an array of configured allowed root directories for a headless host.
 * Rejects empty lists, relative paths, UNC/device paths, traversal segments, and forbidden secret/vault roots.
 */
export function validateAllowedRoots(allowedRoots: readonly string[], opts?: AllowedRootsOptions): string[] {
  if (!Array.isArray(allowedRoots) || allowedRoots.length === 0) {
    fail('EMPTY_ALLOWLIST', 'Headless execution host requires at least one explicit allowed root directory.');
  }

  const plat = effectivePlatform(opts);
  const lexicalOnly = isRemoteLexicalMode(opts);
  const normalized: string[] = [];
  const seen = new Set<string>();

  for (const root of allowedRoots) {
    if (typeof root !== 'string' || !root.trim() || root.includes('\0')) {
      fail('INVALID_PATH', 'Allowed root must be a non-empty local absolute path.');
    }
    if (isNetworkOrDevicePath(root)) {
      fail('INVALID_PATH', `Refusing network or device allowed root: ${root}`);
    }
    if (lexicalOnly) {
      const normalizedRoot = normalizeRemotePath(root, plat);
      assertNotForbiddenPath(root, opts);
      assertNotForbiddenPath(normalizedRoot, opts);
      const key = normalizeForComparePlatform(normalizedRoot, plat, true);
      if (!seen.has(key)) {
        seen.add(key);
        normalized.push(normalizedRoot);
      }
      continue;
    }
    if (!path.isAbsolute(root)) {
      fail('RELATIVE_PATH', `Allowed root must be an absolute path: ${root}`);
    }
    if (hasRawTraversalSegment(root)) {
      fail('PATH_TRAVERSAL', `Allowed root must not contain traversal segments: ${root}`);
    }
    const realRoot = resolveRealPathWalkingUp(root);
    if (isNetworkOrDevicePath(realRoot)) {
      fail('INVALID_PATH', `Refusing network-backed allowed root: ${root}`);
    }
    assertNotForbiddenPath(root, opts);
    assertNotForbiddenPath(realRoot, opts);

    const key = normalizeForCompare(realRoot);
    if (!seen.has(key)) {
      seen.add(key);
      normalized.push(realRoot);
    }
  }

  return normalized;
}

/**
 * Verifies that `targetPath` resolves cleanly inside one of `allowedRoots` after symlink/junction resolution
 * (walking up to the nearest existing ancestor for non-existent leaf paths), and is never a forbidden
 * `.git/hooks`, ambient Obsidian Vault, `~/.ssh`, `SecretStore`, `page.key`, `*-key.json`, `.credentials.json`,
 * `.env`, or `auth.json` path.
 * When `opts.remotePlatform` differs from local `process.platform` (or `opts.skipLocalFsCheck` is set),
 * performs strict platform-appropriate lexical normalization and containment without touching the local OS filesystem.
 * Returns the canonical resolved real (or remote-normalized) path.
 */
export function assertPathWithinAllowedRoots(
  targetPath: string,
  allowedRoots: readonly string[],
  opts?: AllowedRootsOptions,
): string {
  const realRoots = validateAllowedRoots(allowedRoots, opts);
  const plat = effectivePlatform(opts);
  const lexicalOnly = isRemoteLexicalMode(opts);

  if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) {
    fail('INVALID_PATH', 'Target path must be a non-empty local absolute path.');
  }
  if (isNetworkOrDevicePath(targetPath)) {
    fail('INVALID_PATH', `Refusing network or device path: ${targetPath}`);
  }
  if (lexicalOnly) {
    const normalizedTarget = normalizeRemotePath(targetPath, plat);
    assertNotForbiddenPath(targetPath, opts);
    assertNotForbiddenPath(normalizedTarget, opts);
    const matchesRoot = realRoots.some((root) => isInsideOrEqual(root, normalizedTarget, opts));
    if (!matchesRoot) {
      fail('PATH_OUTSIDE_ALLOWED_ROOTS', `Remote path is outside configured allowed roots: ${targetPath}`);
    }
    return normalizedTarget;
  }

  if (!path.isAbsolute(targetPath)) {
    fail('RELATIVE_PATH', `Refusing relative path outside allowed roots: ${targetPath}`);
  }
  if (hasRawTraversalSegment(targetPath)) {
    fail('PATH_TRAVERSAL', `Refusing path with traversal segments: ${targetPath}`);
  }

  // Enforce forbidden checks on raw lexical target first so symlinks named e.g. `.env` are always blocked.
  assertNotForbiddenPath(targetPath, opts);

  const lexicalTarget = path.resolve(targetPath);
  const lexicalMatchesRoot = allowedRoots.some((root) => isInsideOrEqual(root, lexicalTarget, opts))
    || realRoots.some((realRoot) => isInsideOrEqual(realRoot, lexicalTarget, opts));

  const realTarget = resolveRealPathWalkingUp(lexicalTarget);
  if (isNetworkOrDevicePath(realTarget)) {
    fail('SYMLINK_ESCAPE', `Refusing symlink/junction resolving to network path: ${targetPath}`);
  }

  // Enforce forbidden checks on the resolved real path too so symlinks pointing into `.ssh`/vault/secrets fail.
  assertNotForbiddenPath(realTarget, opts);

  const realMatchesRoot = realRoots.some((realRoot) => isInsideOrEqual(realRoot, realTarget, opts));
  if (!realMatchesRoot) {
    if (lexicalMatchesRoot) {
      fail('SYMLINK_ESCAPE', `Refusing symlink or junction escaping allowed roots: ${targetPath}`);
    }
    fail('PATH_OUTSIDE_ALLOWED_ROOTS', `Path is outside configured allowed roots: ${targetPath}`);
  }

  return realTarget;
}

/**
 * Validates a content-addressed artifact's `relativePath` (strictly relative POSIX-style subpath;
 * refuses traversal, absolute paths, drive prefixes, `.git/hooks`, `.ssh`, `SecretStore`, `.env`,
 * `page.key`, `*-key.json`, `.credentials.json`, and `auth.json`).
 */
export function assertSafeRelativeArtifactPath(relativePath: string, opts?: AllowedRootsOptions): string {
  if (typeof relativePath !== 'string' || !relativePath.trim() || relativePath.includes('\0')) {
    fail('INVALID_PATH', 'Artifact relativePath must be a non-empty relative path.');
  }
  const trimmed = relativePath.trim();
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[A-Za-z]:/.test(trimmed) || path.isAbsolute(trimmed)) {
    fail('INVALID_PATH', `Artifact relativePath must not be absolute: ${relativePath}`);
  }
  if (trimmed.includes('\\')) {
    fail('INVALID_PATH', `Artifact relativePath must use forward slashes: ${relativePath}`);
  }
  const segments = trimmed.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) {
    fail('PATH_TRAVERSAL', `Artifact relativePath must not contain empty, ".", or ".." segments: ${relativePath}`);
  }
  assertNotForbiddenPath(trimmed, opts);
  return trimmed;
}

function isAmbientForwardingObject(input: AmbientSecretForwardingInput): input is AmbientSecretForwardingObject {
  if (!input || typeof input !== 'object') return false;
  const rec = input as Record<string, unknown>;
  return 'env' in rec
    || 'mounts' in rec
    || 'mountAmbientVault' in rec
    || 'mountAmbientSsh' in rec
    || 'mountSecretStore' in rec
    || 'vaultPaths' in rec
    || 'homeDir' in rec;
}

function assertMountStringClean(rawMount: string, opts: AllowedRootsOptions, context: string): void {
  if (!rawMount.trim()) return;
  try {
    assertNotForbiddenPath(rawMount, opts);
  } catch (err) {
    if (err instanceof HeadlessHostAllowlistError) {
      fail('AMBIENT_SECRET_FORWARDING_FORBIDDEN', `Refusing ambient secret/vault mount in ${context}: ${rawMount}`, err);
    }
    throw err;
  }
}

/**
 * Refuses ambient forwarding of Obsidian Vaults, SSH agents/keys, `SecretStore`, `page.key`,
 * `*-key.json`, `.credentials.json`, `.env`, `auth.json`, or provider API credentials via
 * environment variables or mount specifications.
 */
export function assertNoAmbientSecretForwarding(envOrMounts: AmbientSecretForwardingInput): void {
  if (!envOrMounts || typeof envOrMounts !== 'object') return;

  const structured: AmbientSecretForwardingObject = isAmbientForwardingObject(envOrMounts)
    ? envOrMounts
    : { env: envOrMounts };

  if (structured.mountAmbientVault === true) {
    fail('AMBIENT_SECRET_FORWARDING_FORBIDDEN', 'Ambient Obsidian Vault mounting is forbidden on headless execution hosts.');
  }
  if (structured.mountAmbientSsh === true) {
    fail('AMBIENT_SECRET_FORWARDING_FORBIDDEN', 'Ambient SSH directory/agent mounting is forbidden on headless execution hosts.');
  }
  if (structured.mountSecretStore === true) {
    fail('AMBIENT_SECRET_FORWARDING_FORBIDDEN', 'Ambient SecretStore mounting is forbidden on headless execution hosts.');
  }

  const pathOpts: AllowedRootsOptions = {
    vaultPaths: structured.vaultPaths,
    homeDir: structured.homeDir,
  };

  if (structured.env) {
    for (const [key, value] of Object.entries(structured.env)) {
      if (!key || key.includes('\0') || !isAllowedHeadlessEnvKey(key)) {
        fail('AMBIENT_SECRET_FORWARDING_FORBIDDEN', `Refusing non-allowlisted environment variable on headless execution host: ${key}`);
      }
      if (typeof value === 'string') {
        if (value.includes('\0')) {
          fail('AMBIENT_SECRET_FORWARDING_FORBIDDEN', `Refusing NUL byte in environment variable: ${key}`);
        }
        if (value.trim()) {
          assertMountStringClean(value, pathOpts, `env.${key}`);
        }
      }
    }
  }

  if (structured.mounts) {
    for (const entry of structured.mounts) {
      if (typeof entry === 'string') {
        assertMountStringClean(entry, pathOpts, 'mount');
        continue;
      }
      if (entry && typeof entry === 'object') {
        if (typeof entry.kind === 'string' && FORBIDDEN_MOUNT_KIND_RE.test(entry.kind)) {
          fail('AMBIENT_SECRET_FORWARDING_FORBIDDEN', `Refusing forbidden ambient mount kind: ${entry.kind}`);
        }
        if (typeof entry.source === 'string') {
          assertMountStringClean(entry.source, pathOpts, 'mount.source');
        }
        if (typeof entry.target === 'string') {
          assertMountStringClean(entry.target, pathOpts, 'mount.target');
        }
      }
    }
  }
}

/**
 * Validates caller-supplied task environment overrides against the strict explicit
 * `HEADLESS_HOST_TASK_SAFE_ENV_ALLOWLIST` (Orion Section 19). Rejects every unlisted key,
 * OS system override (`PATH`, `COMSPEC`, `SYSTEMROOT`, `WINDIR`, etc.), runtime injection
 * variable (`NODE_OPTIONS`, `LD_PRELOAD`, `ELECTRON_RUN_AS_NODE`, etc.), credential/token,
 * `AGENTIC_OS_*`, `LATTICE_*_TOKEN`, and any forbidden path value.
 */
export function assertAllowedTaskEnv(
  env: Readonly<Record<string, string | undefined>> | undefined,
  opts?: AllowedRootsOptions,
): Record<string, string> {
  const sanitized: Record<string, string> = {};
  if (!env) return sanitized;
  const pathOpts: AllowedRootsOptions = opts ?? {};
  for (const [key, value] of Object.entries(env)) {
    if (!key || key.includes('\0') || !isAllowedHeadlessTaskEnvKey(key)) {
      fail('AMBIENT_SECRET_FORWARDING_FORBIDDEN', `Refusing non-allowlisted task environment variable: ${key}`);
    }
    if (value === undefined) continue;
    if (typeof value !== 'string' || value.includes('\0')) {
      fail('AMBIENT_SECRET_FORWARDING_FORBIDDEN', `Refusing invalid value for task environment variable: ${key}`);
    }
    if (value.trim()) {
      assertMountStringClean(value, pathOpts, `env.${key}`);
    }
    sanitized[key.toUpperCase()] = value;
  }
  return sanitized;
}

/**
 * Builds a strictly allowlisted child-process environment for headless host task launch (Orion Section 19).
 * Inherits ONLY `HEADLESS_HOST_BASE_ENV_ALLOWLIST` from `baseEnv` (stripping every unlisted host env var,
 * including pairing keys, API keys, `NODE_OPTIONS`, `LD_PRELOAD`, `ELECTRON_RUN_AS_NODE`, `AGENTIC_OS_*`,
 * `LATTICE_*_TOKEN`), and overlays ONLY `HEADLESS_HOST_TASK_SAFE_ENV_ALLOWLIST` from `extra`.
 */
export function buildSanitizedHeadlessChildEnv(
  extra?: Readonly<Record<string, string | undefined>>,
  baseEnv: NodeJS.ProcessEnv = process.env,
  opts?: AllowedRootsOptions,
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  const seenBaseUpper = new Map<string, string>();
  const pathOpts: AllowedRootsOptions = opts ?? {};

  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value !== 'string' || value.includes('\0')) continue;
    const upper = key.toUpperCase();
    if (!BASE_ENV_ALLOWLIST_SET.has(upper) || seenBaseUpper.has(upper)) continue;
    clean[key] = value;
    seenBaseUpper.set(upper, key);
  }

  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (typeof value !== 'string' || value.includes('\0')) continue;
      const upper = key.toUpperCase();
      if (!TASK_SAFE_ENV_ALLOWLIST_SET.has(upper)) continue;
      if (value.trim()) {
        assertMountStringClean(value, pathOpts, `env.${key}`);
      }
      const existingKey = seenBaseUpper.get(upper);
      if (existingKey && existingKey !== upper) {
        delete clean[existingKey];
      }
      clean[upper] = value;
      seenBaseUpper.set(upper, upper);
    }
  }

  return clean;
}
