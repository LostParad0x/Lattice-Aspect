import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FORMER_PRODUCT_NAME, PRODUCT_NAME } from './brand.js';

/**
 * Side-by-side install channel contract & runtime isolation guard (WP-2.5, 2026-12-03).
 *
 * Keeps Lattice Aspect strictly isolated from v1 (distinct appId, install folder, userData profile,
 * data/backups/worktrees/attachments, ports, user-dir markers, MCP entry name, no join-link scheme,
 * no remote door, no auto-update, no default MCP gateway). Must stay zero-dependency (Node built-ins
 * + local shared modules only) so desktop/main.ts can statically import it (desktop/packaging.test.ts).
 */
export type InstallChannel = 'v1' | 'v2';

export const INSTALL_CHANNEL_ENV = 'LATTICE_INSTALL_CHANNEL';
export const CHANNEL_MANIFEST_FILE = 'channel.json';
export const V1_DESKTOP_PACKAGE_NAME = 'agentic-os-desktop';
export const V2_DESKTOP_PACKAGE_NAME = 'lattice-aspect-desktop';

/**
 * Canonical list of every path-carrying environment variable checked by v2's runtime isolation guard (WP-2.5 J4).
 * AOS_LEASES_DIR is intentionally excluded because heavy-job leases are shared across v1 and v2 by design.
 */
export const V2_ISOLATED_PATH_ENV_VARS = [
  'AGENTIC_OS_DATA',
  'AGENTIC_OS_DATA_DIR',
  'AGENTIC_OS_LOCAL_DIR',
  'AGENTIC_OS_WORKTREES',
  'AGENTIC_OS_ATTACHMENTS',
  'AGENTIC_OS_BACKUPS',
  'AGENTIC_OS_INDEXES',
  'AOS_UPDATE_MARKER',
  'AOS_ISSUES_INBOX',
  'AOS_GATEWAY_DIR',
  'AOS_GATEWAY_STATUS',
  'AOS_GATEWAY_BACKEND',
  'AOS_MCP_CLIENTS_FILE',
  'AOS_MCP_DELIVERY_KEY_FILE',
  'AOS_MCP_EVENTS_DIR',
  'AOS_MCP_EVENTS_KEY_FILE',
  'AOS_MCP_REMOTE_FILE',
] as const;

export const V1_SERVICE_PORT = 4871;
export const V1_CLIENT_DEV_PORT = 4870;
export const V1_REMOTE_PORT = 4873;
export const V1_GATEWAY_PORT = 4875;
export const V1_RESERVED_PORTS: readonly number[] = [4870, 4871, 4872, 4873, 4874, 4875];

// The retired trial identity remains a separate installation on this PC.
export const TRIAL_PORTS = [4890, 4891, 4892, 4893, 4894, 4895];
const TRIAL_NAME = 'Lattice Aspect v2';
export const V2_SERVICE_PORT = 4921;
export const V2_CLIENT_DEV_PORT = 4920;
export const V2_REMOTE_PORT = 4923;
export const V2_GATEWAY_PORT = 4925;

export const V1_MCP_SERVER_NAME = 'agentic-os';
export const V2_MCP_SERVER_NAME = 'lattice-aspect';

export const V2_APP_ID = 'app.lattice-aspect';
export const V2_PRODUCT_NAME = PRODUCT_NAME;
export const V2_EXECUTABLE_NAME = PRODUCT_NAME;
export const V2_INSTALL_DIR_NAME = PRODUCT_NAME;
export const V2_PROFILE_FOLDER = PRODUCT_NAME;
export const V2_STAGE_DIR = 'app-stage-v2';
export const V2_RELEASE_SUBDIR = 'v2';
export const V2_ARTIFACT_PREFIX = 'Lattice-Aspect-Setup';
export const V2_BUILD_SCRIPT = 'app:build:v2';
export const V2_DATA_FOLDER_NAME = PRODUCT_NAME;
export const V2_USER_SUBDIR = 'release';

export class ChannelConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChannelConflictError';
  }
}

export interface ChannelProfile {
  readonly channel: InstallChannel;
  readonly productName: string;
  readonly executableName: string;
  readonly installDirName: string;
  readonly profileFolder: string;
  readonly stageDir: string;
  readonly releaseSubdir: string;
  readonly artifactPrefix: string;
  readonly buildScript: string;
  readonly mcpServerName: string;
  readonly defaultPort: number;
  readonly defaultClientDevPort: number;
  readonly defaultRemotePort: number;
  readonly defaultGatewayPort: number;
  readonly joinLinksAllowed: boolean;
  readonly remoteDoorAllowed: boolean;
  readonly autoUpdateAllowed: boolean;
}

export interface V2ChannelPaths {
  readonly localBase: string;
  /** Where agents get folders of their own to work in: <home>/Lattice Aspect. Not in localBase since 2026-12-30:
   * Codex 0.180 refuses to write-sandbox any folder under AppData ("no writable root capability SIDs"),
   * so every Codex agent there had to ask before each command. localBase only when that is not under the home's AppData. */
  readonly agentBase: string;
  readonly userBase: string;
  readonly installDir: string;
  readonly exePath: string;
  readonly data: string;
  readonly worktrees: string;
  readonly attachments: string;
  readonly backups: string;
  readonly updateMarker: string;
  readonly issuesInbox: string;
  readonly gateway: string;
  readonly gatewayStatus: string;
  readonly gatewayBackend: string;
  /** Shared machine-wide heavy-job lease folder across v1 and v2. */
  readonly leases: string;
}

export interface GitCheckoutInfo {
  readonly repo: string;
  readonly mainCheckout: string;
  readonly isGit: boolean;
  readonly isWorktree: boolean;
  readonly branch: string;
}

export interface ProtectedV1Roots {
  readonly installDirs: readonly string[];
  readonly localDirs: readonly string[];
  readonly profileDirs: readonly string[];
  readonly userProtected: readonly string[];
  readonly repoDirs: readonly string[];
  readonly mainDataDirs: readonly string[];
  readonly backupsDirs: readonly string[];
}

export interface V2RuntimeIsolationInput {
  readonly channel: InstallChannel;
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
  readonly repoDir?: string;
  readonly v1RepoDirs?: readonly string[];
  readonly profileDir?: string;
  readonly dataDir?: string;
  readonly localDir?: string;
  readonly worktreesDir?: string;
  readonly attachmentsDir?: string;
  readonly backupsDir?: string;
  readonly indexesDir?: string;
  readonly gatewayDir?: string;
  readonly clientsFile?: string;
  readonly eventsDir?: string;
  readonly eventsKeyFile?: string;
  readonly remoteFile?: string;
  readonly deliveryKeyFile?: string;
  readonly updateMarker?: string;
  readonly gatewayStatus?: string;
  readonly gatewayBackend?: string;
  readonly issuesInbox?: string;
  readonly port?: number;
  readonly clientDevPort?: number;
  readonly gatewayPort?: number;
  readonly backendPort?: number;
  readonly remotePort?: number;
  readonly reservedPorts?: readonly number[];
}

export type ChannelManifestRead =
  | { readonly state: 'ok'; readonly channel: InstallChannel }
  | { readonly state: 'missing' }
  | { readonly state: 'unreadable' | 'invalid'; readonly detail: string };

export type PackageChannelMarker = InstallChannel | 'unreadable' | 'invalid' | undefined;

export function normalizeInstallChannel(raw: unknown): InstallChannel | undefined {
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim().toLowerCase();
  if (v === 'v1' || v === 'v2') return v;
  return undefined;
}

/**
 * Inspects app-dist/channel.json written during desktop staging, distinguishing missing from unreadable/invalid
 * so a packaged v2 shell with a corrupted or unreadable manifest fails closed (WP-2.5 J1).
 */
export function readChannelManifestStatus(appRoot: string): ChannelManifestRead {
  const file = path.join(appRoot, 'app-dist', CHANNEL_MANIFEST_FILE);
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { state: 'missing' };
    return { state: 'unreadable', detail: `could not read ${file} (${code ?? (err as Error).message})` };
  }
  let parsed: { channel?: unknown };
  try {
    parsed = JSON.parse(raw) as { channel?: unknown };
  } catch (err) {
    return { state: 'invalid', detail: `${file} is not valid JSON (${(err as Error).message})` };
  }
  const channel = normalizeInstallChannel(parsed?.channel);
  if (!channel) {
    return { state: 'invalid', detail: `${file} has invalid channel "${String(parsed?.channel)}" (expected v1 or v2)` };
  }
  return { state: 'ok', channel };
}

/** Reads app-dist/channel.json written during desktop staging; returns undefined if absent, unreadable, or invalid. */
export function readChannelManifest(appRoot: string): InstallChannel | undefined {
  const status = readChannelManifestStatus(appRoot);
  return status.state === 'ok' ? status.channel : undefined;
}

/**
 * Reads the embedded defaultRepo from a packaged v2 app-dist/channel.json manifest.
 * Returns undefined for non-v2 manifests, missing/unreadable/corrupt files, or relative paths.
 */
export function readChannelDefaultRepo(appRoot: string): string | undefined {
  const file = path.join(appRoot, 'app-dist', CHANNEL_MANIFEST_FILE);
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw) as { channel?: unknown; defaultRepo?: unknown };
    if (normalizeInstallChannel(parsed?.channel) !== 'v2') return undefined;
    if (typeof parsed?.defaultRepo !== 'string') return undefined;
    const trimmed = parsed.defaultRepo.trim();
    if (!trimmed || !path.isAbsolute(trimmed)) return undefined;
    return trimmed;
  } catch {
    return undefined;
  }
}

/**
 * Second packaged channel marker derived from <appRoot>/package.json name (WP-2.5 J1):
 * - 'lattice-aspect-desktop' => 'v2'
 * - 'agentic-os-desktop' => 'v1'
 * - repo root ('agentic-os') or absent package.json => undefined
 */
export function readPackageChannelMarker(appRoot: string): PackageChannelMarker {
  const file = path.join(appRoot, 'package.json');
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return undefined;
    return 'unreadable';
  }
  let parsed: { name?: unknown };
  try {
    parsed = JSON.parse(raw) as { name?: unknown };
  } catch {
    return 'invalid';
  }
  if (parsed?.name === V2_DESKTOP_PACKAGE_NAME) return 'v2';
  if (parsed?.name === V1_DESKTOP_PACKAGE_NAME) return 'v1';
  return undefined;
}

function rawChannelFromArgv(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    if (arg === '--channel') return argv[i + 1] ?? '';
    if (arg.startsWith('--channel=')) return arg.slice('--channel='.length);
  }
  return undefined;
}

/**
 * Resolves the active install channel.
 * Packaged identity (app-dist/channel.json and package.json name) always takes precedence so a packaged v2 shell
 * can never be silently downgraded to v1; for strict refusal on missing/unreadable/disagreeing markers use
 * resolveStrictInstallChannel.
 */
export function resolveInstallChannel(opts: {
  explicit?: unknown;
  argv?: readonly string[];
  env?: NodeJS.ProcessEnv;
  appRoot?: string;
} = {}): InstallChannel {
  if (opts.appRoot) {
    const manifest = readChannelManifestStatus(opts.appRoot);
    if (manifest.state === 'ok') return manifest.channel;
    const pkgMarker = readPackageChannelMarker(opts.appRoot);
    if (pkgMarker === 'v2') return 'v2';
  }
  const fromExplicit = normalizeInstallChannel(opts.explicit);
  if (fromExplicit) return fromExplicit;
  if (opts.argv) {
    const fromArg = normalizeInstallChannel(rawChannelFromArgv(opts.argv));
    if (fromArg) return fromArg;
  }
  const env = opts.env ?? process.env;
  const fromEnv = normalizeInstallChannel(env[INSTALL_CHANNEL_ENV]);
  if (fromEnv) return fromEnv;
  return 'v1';
}

/**
 * Strict channel resolution for entry points (WP-2.5 I4, I13, J1):
 * - Rejects unknown --channel or LATTICE_INSTALL_CHANNEL values.
 * - Rejects unreadable or invalid app-dist/channel.json or package.json.
 * - A packaged v2 shell (package.json name "lattice-aspect-desktop") REQUIRES a readable app-dist/channel.json
 *   declaring "v2"; missing, unreadable, invalid, or disagreeing markers throw ChannelConflictError.
 * - Packaged identity wins; any disagreeing --channel or LATTICE_INSTALL_CHANNEL throws ChannelConflictError.
 * - Unpackaged runs where both --channel and LATTICE_INSTALL_CHANNEL are given and disagree also throw ChannelConflictError.
 */
export function resolveStrictInstallChannel(opts: {
  explicit?: unknown;
  argv?: readonly string[];
  env?: NodeJS.ProcessEnv;
  appRoot?: string;
} = {}): InstallChannel {
  const env = opts.env ?? process.env;
  const manifest: ChannelManifestRead = opts.appRoot ? readChannelManifestStatus(opts.appRoot) : { state: 'missing' };
  const pkgMarker: PackageChannelMarker = opts.appRoot ? readPackageChannelMarker(opts.appRoot) : undefined;

  if (manifest.state === 'unreadable' || manifest.state === 'invalid') {
    throw new ChannelConflictError(`Packaged channel manifest is ${manifest.state}: ${manifest.detail}.`);
  }
  if (pkgMarker === 'unreadable' || pkgMarker === 'invalid') {
    throw new ChannelConflictError(`Packaged app package.json is ${pkgMarker} under ${opts.appRoot}.`);
  }
  if (pkgMarker === 'v2') {
    if (manifest.state !== 'ok') {
      throw new ChannelConflictError(`Packaged v2 shell (${V2_DESKTOP_PACKAGE_NAME}) is missing app-dist/${CHANNEL_MANIFEST_FILE}; refusing to fall back to v1.`);
    }
    if (manifest.channel !== 'v2') {
      throw new ChannelConflictError(`Packaged v2 shell (${V2_DESKTOP_PACKAGE_NAME}) disagrees with app-dist/${CHANNEL_MANIFEST_FILE} (${manifest.channel}).`);
    }
  }
  if (pkgMarker === 'v1' && manifest.state === 'ok' && manifest.channel !== 'v1') {
    throw new ChannelConflictError(`Packaged v1 shell (${V1_DESKTOP_PACKAGE_NAME}) disagrees with app-dist/${CHANNEL_MANIFEST_FILE} (${manifest.channel}).`);
  }

  let explicitChannel: InstallChannel | undefined;
  if (opts.explicit !== undefined) {
    explicitChannel = normalizeInstallChannel(opts.explicit);
    if (!explicitChannel) throw new ChannelConflictError(`Unknown --channel "${String(opts.explicit)}" (expected v1 or v2).`);
  }

  let argvChannel: InstallChannel | undefined;
  if (opts.argv) {
    const rawArg = rawChannelFromArgv(opts.argv);
    if (rawArg !== undefined) {
      argvChannel = normalizeInstallChannel(rawArg);
      if (!argvChannel) throw new ChannelConflictError(`Unknown --channel "${rawArg}" (expected v1 or v2).`);
    }
  }

  const rawEnv = env[INSTALL_CHANNEL_ENV];
  let envChannel: InstallChannel | undefined;
  if (rawEnv !== undefined && rawEnv.trim().length > 0) {
    envChannel = normalizeInstallChannel(rawEnv);
    if (!envChannel) throw new ChannelConflictError(`Unknown ${INSTALL_CHANNEL_ENV}="${rawEnv}" (expected v1 or v2).`);
  }

  if (explicitChannel && argvChannel && explicitChannel !== argvChannel) {
    throw new ChannelConflictError(`Conflicting --channel values (${explicitChannel} vs ${argvChannel}).`);
  }
  const cliChannel = explicitChannel ?? argvChannel;

  const packagedChannel: InstallChannel | undefined = manifest.state === 'ok' ? manifest.channel : pkgMarker;
  if (packagedChannel) {
    if (cliChannel && cliChannel !== packagedChannel) {
      throw new ChannelConflictError(`Packaged ${packagedChannel} shell refuses to start as ${cliChannel} (--channel).`);
    }
    if (envChannel && envChannel !== packagedChannel) {
      throw new ChannelConflictError(`Packaged ${packagedChannel} shell refuses to start with ${INSTALL_CHANNEL_ENV}=${envChannel}.`);
    }
    return packagedChannel;
  }

  if (cliChannel && envChannel && cliChannel !== envChannel) {
    throw new ChannelConflictError(`Conflicting install channel: --channel=${cliChannel} disagrees with ${INSTALL_CHANNEL_ENV}=${envChannel}.`);
  }

  return cliChannel ?? envChannel ?? 'v1';
}

export function channelProfile(channel: InstallChannel): ChannelProfile {
  if (channel === 'v2') {
    return {
      channel: 'v2',
      productName: V2_PRODUCT_NAME,
      executableName: V2_EXECUTABLE_NAME,
      installDirName: V2_INSTALL_DIR_NAME,
      profileFolder: V2_PROFILE_FOLDER,
      stageDir: V2_STAGE_DIR,
      releaseSubdir: V2_RELEASE_SUBDIR,
      artifactPrefix: V2_ARTIFACT_PREFIX,
      buildScript: V2_BUILD_SCRIPT,
      mcpServerName: V2_MCP_SERVER_NAME,
      defaultPort: V2_SERVICE_PORT,
      defaultClientDevPort: V2_CLIENT_DEV_PORT,
      defaultRemotePort: V2_REMOTE_PORT,
      defaultGatewayPort: V2_GATEWAY_PORT,
      joinLinksAllowed: true,
      remoteDoorAllowed: true,
      autoUpdateAllowed: false,
    };
  }
  return {
    channel: 'v1',
    productName: PRODUCT_NAME,
    executableName: FORMER_PRODUCT_NAME,
    installDirName: FORMER_PRODUCT_NAME,
    profileFolder: FORMER_PRODUCT_NAME,
    stageDir: 'app-stage',
    releaseSubdir: '',
    artifactPrefix: 'Agentic-OS-Setup',
    buildScript: 'app:build',
    mcpServerName: V1_MCP_SERVER_NAME,
    defaultPort: V1_SERVICE_PORT,
    defaultClientDevPort: V1_CLIENT_DEV_PORT,
    defaultRemotePort: V1_REMOTE_PORT,
    defaultGatewayPort: V1_GATEWAY_PORT,
    joinLinksAllowed: true,
    remoteDoorAllowed: true,
    autoUpdateAllowed: true,
  };
}

function localAppDataDir(env: NodeJS.ProcessEnv, home: string): string {
  const local = env.LOCALAPPDATA?.trim();
  if (local && path.isAbsolute(local)) return path.resolve(local);
  if (process.platform === 'win32') return path.join(home, 'AppData', 'Local');
  const xdg = env.XDG_DATA_HOME?.trim();
  if (xdg && path.isAbsolute(xdg)) return path.resolve(xdg);
  return path.join(home, '.local', 'share');
}

function roamingAppDataDir(env: NodeJS.ProcessEnv, home: string): string {
  const appData = env.APPDATA?.trim();
  if (appData && path.isAbsolute(appData)) return path.resolve(appData);
  if (process.platform === 'win32') return path.join(home, 'AppData', 'Roaming');
  const xdg = env.XDG_CONFIG_HOME?.trim();
  if (xdg && path.isAbsolute(xdg)) return path.resolve(xdg);
  return path.join(home, '.config');
}

function effectiveHome(env: NodeJS.ProcessEnv, home?: string): string {
  if (home && home.trim()) return path.resolve(home);
  if (process.platform === 'win32' && env.USERPROFILE?.trim() && path.isAbsolute(env.USERPROFILE.trim())) {
    return path.resolve(env.USERPROFILE.trim());
  }
  if (env.HOME?.trim() && path.isAbsolute(env.HOME.trim())) {
    return path.resolve(env.HOME.trim());
  }
  return path.resolve(os.homedir());
}

/**
 * Resolves a path to its canonical real path even when leaf segments do not exist yet (WP-2.5 I11):
 * walks up to the deepest existing ancestor, resolves junctions/symlinks/8.3 names via realpathSync.native,
 * then rejoins the non-existent tail segments.
 */
export function resolveRealPath(p: string): string {
  if (!p) return '';
  const abs = path.resolve(p);
  const tail: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      const real = fs.realpathSync.native(cur);
      const joined = tail.length ? path.join(real, ...tail.reverse()) : real;
      return normalizeReal(joined);
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return normalizeReal(abs);
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

function normalizeReal(p: string): string {
  const root = path.parse(p).root;
  const trimmed = p.length > root.length ? p.replace(/[\\/]+$/, '') : p;
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

export function sameRealPath(a: string, b: string): boolean {
  return !!a && !!b && resolveRealPath(a) === resolveRealPath(b);
}

/**
 * Bidirectional path containment on resolved real paths (WP-2.5 I7):
 * returns true if a === b, a is inside b, OR b is inside a.
 */
export function pathsOverlap(a: string, b: string): boolean {
  if (!a || !b) return false;
  return resolvedPathsOverlap(resolveRealPath(a), resolveRealPath(b));
}

function resolvedPathsOverlap(ra: string, rb: string): boolean {
  if (ra === rb) return true;
  const sep = process.platform === 'win32' ? '\\' : '/';
  const aPrefix = ra.endsWith(sep) ? ra : `${ra}${sep}`;
  const bPrefix = rb.endsWith(sep) ? rb : `${rb}${sep}`;
  return ra.startsWith(bPrefix) || rb.startsWith(aPrefix);
}

/**
 * Pure filesystem inspection of a git checkout (zero subprocesses; works in Node & Electron).
 * Distinguishes a primary git checkout (.git directory) from a linked worktree (.git file).
 */
export function inspectGitCheckoutSync(dir: string): GitCheckoutInfo {
  const resolved = path.resolve(dir);
  const dotGit = path.join(resolved, '.git');
  let st: fs.Stats;
  try {
    st = fs.statSync(dotGit);
  } catch {
    return { repo: resolved, mainCheckout: resolved, isGit: false, isWorktree: false, branch: '' };
  }

  const readBranch = (gitDir: string): string => {
    try {
      const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
      const match = /^ref:\s+refs\/heads\/(.+)$/.exec(head);
      return match ? match[1]!.trim() : '';
    } catch {
      return '';
    }
  };

  if (st.isDirectory()) {
    return {
      repo: resolved,
      mainCheckout: resolved,
      isGit: true,
      isWorktree: false,
      branch: readBranch(dotGit),
    };
  }

  if (st.isFile()) {
    try {
      const content = fs.readFileSync(dotGit, 'utf8').trim();
      const m = /^gitdir:\s*(.+)$/im.exec(content);
      if (!m) return { repo: resolved, mainCheckout: resolved, isGit: false, isWorktree: false, branch: '' };
      const gitDir = path.resolve(resolved, m[1]!.trim());
      let commonDir = gitDir;
      try {
        const commondirText = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim();
        if (commondirText) commonDir = path.resolve(gitDir, commondirText);
      } catch {
        // Fallback when commondir is absent: standard .git/worktrees/<name> layout
        const parent = path.dirname(gitDir);
        if (path.basename(parent).toLowerCase() === 'worktrees') commonDir = path.dirname(parent);
      }
      const mainCheckout = path.dirname(commonDir);
      return {
        repo: resolved,
        mainCheckout,
        isGit: true,
        isWorktree: !sameRealPath(resolved, mainCheckout),
        branch: readBranch(gitDir),
      };
    } catch {
      return { repo: resolved, mainCheckout: resolved, isGit: false, isWorktree: false, branch: '' };
    }
  }

  return { repo: resolved, mainCheckout: resolved, isGit: false, isWorktree: false, branch: '' };
}

export function defaultBackupsForCheckout(checkoutRoot: string): string {
  const root = path.resolve(checkoutRoot);
  return path.join(path.dirname(root), `${path.basename(root)}-Backups`);
}

function uniquePaths(items: readonly (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!item || !item.trim()) continue;
    const key = resolveRealPath(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(path.resolve(item));
  }
  return out;
}

/**
 * Protected v1 roots derived from BOTH env.LOCALAPPDATA/APPDATA and the home folder's standard Windows
 * AppData paths (WP-2.5 I11: changing LOCALAPPDATA alone cannot hide the user's v1 installation).
 */
export function protectedV1Roots(opts: {
  env?: NodeJS.ProcessEnv;
  home?: string;
  repoDir?: string;
  v1RepoDirs?: readonly string[];
} = {}): ProtectedV1Roots {
  const env = opts.env ?? process.env;
  const home = effectiveHome(env, opts.home);
  const envLocal = localAppDataDir(env, home);
  const envRoaming = roamingAppDataDir(env, home);
  const stdLocal = process.platform === 'win32' ? path.join(home, 'AppData', 'Local') : envLocal;
  const stdRoaming = process.platform === 'win32' ? path.join(home, 'AppData', 'Roaming') : envRoaming;

  const installDirs = uniquePaths([
    path.join(envLocal, 'Programs', FORMER_PRODUCT_NAME),
    path.join(stdLocal, 'Programs', FORMER_PRODUCT_NAME),
    path.join(envLocal, 'Programs', TRIAL_NAME),
    path.join(stdLocal, 'Programs', TRIAL_NAME),
  ]);
  const localDirs = uniquePaths([
    path.join(envLocal, FORMER_PRODUCT_NAME),
    path.join(stdLocal, FORMER_PRODUCT_NAME),
    path.join(envLocal, TRIAL_NAME),
    path.join(stdLocal, TRIAL_NAME),
    path.join(envLocal, `${FORMER_PRODUCT_NAME} MCP`),
    path.join(stdLocal, `${FORMER_PRODUCT_NAME} MCP`),
  ]);
  const profileDirs = uniquePaths([
    path.join(envRoaming, FORMER_PRODUCT_NAME),
    path.join(stdRoaming, FORMER_PRODUCT_NAME),
    path.join(envRoaming, TRIAL_NAME),
    path.join(stdRoaming, TRIAL_NAME),
  ]);

  const userRoot = path.join(home, '.agentic-os');
  const userProtected = uniquePaths([
    path.join(userRoot, 'mcp'),
    path.join(userRoot, 'updating.json'),
    path.join(userRoot, 'gateway-status.json'),
    path.join(userRoot, 'gateway-backend.json'),
    path.join(userRoot, 'issues-inbox'),
    path.join(userRoot, 'v2'),
  ]);

  const discoveredMain = opts.repoDir ? (() => {
    const info = inspectGitCheckoutSync(opts.repoDir);
    return info.isGit ? info.mainCheckout : undefined;
  })() : undefined;

  const repoDirs = uniquePaths([discoveredMain, ...(opts.v1RepoDirs ?? [])]);
  const mainDataDirs = uniquePaths(repoDirs.map((r) => path.join(r, 'data')));
  const backupsDirs = uniquePaths(repoDirs.map((r) => defaultBackupsForCheckout(r)));

  return { installDirs, localDirs, profileDirs, userProtected, repoDirs, mainDataDirs, backupsDirs };
}

/**
 * Runtime isolation check enforced inside v2 desktop, server, and MCP gateway entry points (WP-2.5 I8 & I9).
 * Uses resolved real paths and bidirectional overlap checks so junctions, symlinks, non-existent leaf paths,
 * and parent-directory overrides cannot reach v1.
 */
export function evaluateV2RuntimeIsolation(opts: V2RuntimeIsolationInput): { ok: boolean; reasons: string[] } {
  if (opts.channel !== 'v2') return { ok: true, reasons: [] };
  const reasons: string[] = [];
  const env = opts.env ?? process.env;
  const reservedPorts = opts.reservedPorts ?? V1_RESERVED_PORTS;
  const roots = protectedV1Roots({ env, home: opts.home, repoDir: opts.repoDir, v1RepoDirs: opts.v1RepoDirs });

  const checkPort = (label: string, value: number | undefined, allowZero = false) => {
    if (value === undefined) return;
    if (allowZero && value === 0) return;
    if (TRIAL_PORTS.includes(value)) reasons.push('The ' + label + ' (' + value + ') is reserved by the previous trial (4890–4895).');
    if (Number.isInteger(value) && reservedPorts.includes(value)) {
      reasons.push(`v2 ${label} (${value}) collides with v1's reserved port range (${reservedPorts[0]}–${reservedPorts[reservedPorts.length - 1]}).`);
    }
  };
  checkPort('service port', opts.port);
  checkPort('remote port', opts.remotePort ?? (env.AGENTIC_OS_REMOTE_PORT ? Number(env.AGENTIC_OS_REMOTE_PORT) : opts.port === undefined ? undefined : opts.port + 2));
  if (env.AOS_MCP_PORT) checkPort('MCP endpoint port', Number(env.AOS_MCP_PORT), true);
  checkPort('dev client port', opts.clientDevPort);
  checkPort('gateway port', opts.gatewayPort, true);
  checkPort('gateway backend port', opts.backendPort);

  // A launch compares each folder with every protected root. Resolve each exact
  // spelling once per synchronous check, including missing leaves. Never reuse
  // that result across checks, a junction or a missing ancestor may have changed.
  const resolved = new Map<string, string>();
  const resolveHere = (item: string) => {
    const prior = resolved.get(item);
    if (prior !== undefined) return prior;
    const real = resolveRealPath(item);
    resolved.set(item, real);
    return real;
  };
  const checkNoOverlap = (label: string, candidate: string | undefined, forbidden: readonly string[], kind: string) => {
    if (!candidate) return;
    for (const target of forbidden) {
      if (target && resolvedPathsOverlap(resolveHere(candidate), resolveHere(target))) {
        reasons.push(`v2 ${label} (${candidate}) overlaps v1's ${kind} (${target}).`);
        return;
      }
    }
  };

  const allForbidden: ReadonlyArray<readonly [readonly string[], string]> = [
    [roots.installDirs, 'install directory'],
    [roots.localDirs, 'local directory'],
    [roots.profileDirs, 'Electron profile directory'],
    [roots.userProtected, 'user-dir state'],
    [roots.mainDataDirs, 'primary checkout data directory'],
    [roots.backupsDirs, 'backups directory'],
  ];

  const checkAgainstAllForbidden = (label: string, candidate: string | undefined) => {
    if (!candidate) return;
    for (const [forbidden, kind] of allForbidden) {
      checkNoOverlap(label, candidate, forbidden, kind);
    }
  };

  if (opts.repoDir) {
    const info = inspectGitCheckoutSync(opts.repoDir);
    if (info.isGit && !info.isWorktree) {
      reasons.push(`v2 repository (${opts.repoDir}) is a primary git checkout; v2 must run from a linked worktree or isolated copy.`);
    }
    for (const v1Repo of roots.repoDirs) {
      if (v1Repo && resolveHere(opts.repoDir) === resolveHere(v1Repo)) {
        reasons.push(`v2 repository (${opts.repoDir}) points to v1's checkout (${v1Repo}).`);
        break;
      }
    }
    checkNoOverlap('repository', opts.repoDir, roots.installDirs, 'install directory');
    checkNoOverlap('repository', opts.repoDir, roots.localDirs, 'local directory');
  }

  checkNoOverlap('profile directory', opts.profileDir, roots.userProtected, 'user-dir state');
  checkNoOverlap('repository', opts.repoDir, roots.userProtected, 'user-dir state');
  checkNoOverlap('repository', opts.repoDir, roots.profileDirs, 'Electron profile directory');
  checkNoOverlap('profile directory', opts.profileDir, roots.profileDirs, 'Electron profile directory');
  checkNoOverlap('profile directory', opts.profileDir, roots.installDirs, 'install directory');
  checkNoOverlap('profile directory', opts.profileDir, roots.localDirs, 'local directory');

  const explicitCandidates: Array<[string, string | undefined]> = [
    ['data directory', opts.dataDir],
    ['local directory', opts.localDir],
    ['worktrees directory', opts.worktreesDir],
    ['attachments directory', opts.attachmentsDir],
    ['backups directory', opts.backupsDir],
    ['indexes directory', opts.indexesDir],
    ['gateway directory', opts.gatewayDir],
    ['MCP clients file', opts.clientsFile],
    ['MCP events directory', opts.eventsDir],
    ['MCP events key file', opts.eventsKeyFile],
    ['MCP remote config file', opts.remoteFile],
    ['MCP delivery key file', opts.deliveryKeyFile],
    ['update marker', opts.updateMarker],
    ['gateway status file', opts.gatewayStatus],
    ['gateway backend file', opts.gatewayBackend],
    ['issues inbox', opts.issuesInbox],
  ];
  for (const [label, candidate] of explicitCandidates) {
    checkAgainstAllForbidden(label, candidate);
  }

  // WP-2.5 J4: centralized check over every path-carrying environment variable in one place.
  for (const varName of V2_ISOLATED_PATH_ENV_VARS) {
    const raw = env[varName]?.trim();
    if (!raw) continue;
    checkAgainstAllForbidden(`environment variable ${varName}`, path.resolve(raw));
  }

  return reasons.length ? { ok: false, reasons } : { ok: true, reasons: [] };
}

export function assertV2RuntimeIsolation(opts: V2RuntimeIsolationInput): void {
  const verdict = evaluateV2RuntimeIsolation(opts);
  if (!verdict.ok) {
    throw new Error(`v2 runtime isolation blocked startup:\n${verdict.reasons.map((r) => `  - ${r}`).join('\n')}`);
  }
}

export function v2ChannelPaths(env: NodeJS.ProcessEnv = process.env, home?: string): V2ChannelPaths {
  const resolvedHome = effectiveHome(env, home);
  const localRoot = localAppDataDir(env, resolvedHome);
  const localBase = path.join(localRoot, V2_DATA_FOLDER_NAME);
  const userBase = path.join(resolvedHome, '.agentic-os', V2_USER_SUBDIR);
  const installDir = path.join(localRoot, 'Programs', V2_INSTALL_DIR_NAME);
  const underAppData = path.relative(path.join(resolvedHome, 'AppData'), localBase);
  const agentBase = underAppData.startsWith('..') || path.isAbsolute(underAppData) ? localBase : path.join(resolvedHome, V2_DATA_FOLDER_NAME);
  return {
    localBase,
    agentBase,
    userBase,
    installDir,
    exePath: path.join(installDir, `${V2_EXECUTABLE_NAME}.exe`),
    data: path.join(localBase, 'data'),
    worktrees: path.join(agentBase, 'worktrees'),
    attachments: path.join(localBase, 'attachments'),
    backups: path.join(localBase, 'backups'),
    updateMarker: path.join(userBase, 'updating.json'),
    issuesInbox: path.join(userBase, 'issues-inbox'),
    gateway: path.join(userBase, 'mcp'),
    gatewayStatus: path.join(userBase, 'gateway-status.json'),
    gatewayBackend: path.join(userBase, 'gateway-backend.json'),
    leases: path.join(resolvedHome, '.agentic-os', 'leases'),
  };
}

export function mergeModulesOff(existing: string | undefined, required: readonly string[]): string {
  const items = new Set(
    (existing ?? '')
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean),
  );
  for (const mod of required) items.add(mod.trim().toLowerCase());
  return [...items].join(',');
}

/**
 * Isolated environment defaults for a v2 process (desktop child server, launcher, or manual v2 run).
 * Module choices come from the person’s settings. Remote and the MCP gateway start off on a fresh install.
 */
export function v2ChannelEnvDefaults(env: NodeJS.ProcessEnv = process.env, home?: string): Record<string, string> {
  const paths = v2ChannelPaths(env, home);
  const localDir = env.AGENTIC_OS_LOCAL_DIR?.trim() ? path.resolve(env.AGENTIC_OS_LOCAL_DIR) : paths.localBase;
  return {
    [INSTALL_CHANNEL_ENV]: 'v2',
    AGENTIC_OS_PORT: env.AGENTIC_OS_PORT?.trim() || String(V2_SERVICE_PORT),
    AGENTIC_OS_CLIENT_DEV_PORT: env.AGENTIC_OS_CLIENT_DEV_PORT?.trim() || String(V2_CLIENT_DEV_PORT),
    AGENTIC_OS_DATA_DIR: env.AGENTIC_OS_DATA_DIR?.trim() ? path.resolve(env.AGENTIC_OS_DATA_DIR) : paths.data,
    AGENTIC_OS_LOCAL_DIR: localDir,
    AGENTIC_OS_BACKUPS: env.AGENTIC_OS_BACKUPS?.trim() ? path.resolve(env.AGENTIC_OS_BACKUPS) : paths.backups,
    AOS_UPDATE_MARKER: env.AOS_UPDATE_MARKER?.trim() ? path.resolve(env.AOS_UPDATE_MARKER) : paths.updateMarker,
    AOS_ISSUES_INBOX: env.AOS_ISSUES_INBOX?.trim() ? path.resolve(env.AOS_ISSUES_INBOX) : paths.issuesInbox,
    AOS_GATEWAY_DIR: env.AOS_GATEWAY_DIR?.trim() ? path.resolve(env.AOS_GATEWAY_DIR) : paths.gateway,
    AOS_GATEWAY_STATUS: env.AOS_GATEWAY_STATUS?.trim() ? path.resolve(env.AOS_GATEWAY_STATUS) : paths.gatewayStatus,
    AOS_GATEWAY_BACKEND: env.AOS_GATEWAY_BACKEND?.trim() ? path.resolve(env.AOS_GATEWAY_BACKEND) : paths.gatewayBackend,
    AGENTIC_OS_MODULES_OFF: env.AGENTIC_OS_MODULES_OFF ?? '',
  };
}
