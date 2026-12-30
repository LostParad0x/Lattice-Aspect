// Side-by-side install channel contract & release guard (WP-2.5, 2026-12-03).
// Plain ESM mirror of shared/install-channel.ts for Node release/packaging scripts.
// Parity with shared/install-channel.ts is verified by server/__tests__/v2-side-by-side.test.ts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { defaultBackups, mainCheckout } from './release-prune.mjs';

export const INSTALL_CHANNEL_ENV = 'LATTICE_INSTALL_CHANNEL';
export const CHANNEL_MANIFEST_FILE = 'channel.json';
export const V1_DESKTOP_PACKAGE_NAME = 'agentic-os-desktop';
export const V2_DESKTOP_PACKAGE_NAME = 'lattice-aspect-desktop';

/**
 * Canonical list of every path-carrying environment variable checked by v2's isolation guards (WP-2.5 J4).
 * Must match V2_ISOLATED_PATH_ENV_VARS in shared/install-channel.ts.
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
];

export const V1_SERVICE_PORT = 4871;
export const V1_CLIENT_DEV_PORT = 4870;
export const V1_REMOTE_PORT = 4873;
export const V1_GATEWAY_PORT = 4875;
export const V1_RESERVED_PORTS = [4870, 4871, 4872, 4873, 4874, 4875];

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
export const V2_PRODUCT_NAME = 'Lattice Aspect';
export const V2_EXECUTABLE_NAME = 'Lattice Aspect';
export const V2_INSTALL_DIR_NAME = 'Lattice Aspect';
export const V2_PROFILE_FOLDER = 'Lattice Aspect';
export const V2_STAGE_DIR = 'app-stage-v2';
export const V2_RELEASE_SUBDIR = 'v2';
export const V2_ARTIFACT_PREFIX = 'Lattice-Aspect-Setup';
export const V2_BUILD_SCRIPT = 'app:build:v2';
export const V2_DATA_FOLDER_NAME = 'Lattice Aspect';
export const V2_USER_SUBDIR = 'release';

export const MUTATING_RELEASE_COMMANDS = ['install', 'snapshot', 'rollback', 'restore', 'prune', 'pin'];

export function normalizeInstallChannel(raw) {
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim().toLowerCase();
  if (v === 'v1' || v === 'v2') return v;
  return undefined;
}

export function resolveInstallChannel({ explicit, argv, env = process.env } = {}) {
  const fromExplicit = normalizeInstallChannel(explicit);
  if (fromExplicit) return fromExplicit;
  if (Array.isArray(argv)) {
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i] ?? '';
      if (arg === '--channel') {
        const parsed = normalizeInstallChannel(argv[i + 1]);
        if (parsed) return parsed;
      } else if (arg.startsWith('--channel=')) {
        const parsed = normalizeInstallChannel(arg.slice('--channel='.length));
        if (parsed) return parsed;
      }
    }
  }
  const fromEnv = normalizeInstallChannel(env?.[INSTALL_CHANNEL_ENV]);
  if (fromEnv) return fromEnv;
  return 'v1';
}

export function channelProfile(channel) {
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
    productName: 'Lattice Aspect',
    executableName: 'Agentic OS',
    installDirName: 'Agentic OS',
    profileFolder: 'Agentic OS',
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

function effectiveHome(env, home) {
  if (home && home.trim()) return path.resolve(home);
  if (process.platform === 'win32' && env?.USERPROFILE?.trim() && path.isAbsolute(env.USERPROFILE.trim())) {
    return path.resolve(env.USERPROFILE.trim());
  }
  if (env?.HOME?.trim() && path.isAbsolute(env.HOME.trim())) {
    return path.resolve(env.HOME.trim());
  }
  return path.resolve(os.homedir());
}

function localAppDataDir(env, home) {
  const local = env?.LOCALAPPDATA?.trim();
  if (local && path.isAbsolute(local)) return path.resolve(local);
  if (process.platform === 'win32') return path.join(home, 'AppData', 'Local');
  const xdg = env?.XDG_DATA_HOME?.trim();
  if (xdg && path.isAbsolute(xdg)) return path.resolve(xdg);
  return path.join(home, '.local', 'share');
}

function roamingAppDataDir(env, home) {
  const appData = env?.APPDATA?.trim();
  if (appData && path.isAbsolute(appData)) return path.resolve(appData);
  if (process.platform === 'win32') return path.join(home, 'AppData', 'Roaming');
  const xdg = env?.XDG_CONFIG_HOME?.trim();
  if (xdg && path.isAbsolute(xdg)) return path.resolve(xdg);
  return path.join(home, '.config');
}

export function v1InstallDir(env = process.env, home) {
  const h = effectiveHome(env, home);
  return path.join(localAppDataDir(env, h), 'Programs', 'Agentic OS');
}

export function defaultBackupsForCheckout(checkoutRoot) {
  const root = path.resolve(checkoutRoot);
  return path.join(path.dirname(root), `${path.basename(root)}-Backups`);
}

export function v2ChannelPaths(env = process.env, home) {
  const h = effectiveHome(env, home);
  const localRoot = localAppDataDir(env, h);
  const localBase = path.join(localRoot, V2_DATA_FOLDER_NAME);
  const userBase = path.join(h, '.agentic-os', V2_USER_SUBDIR);
  const installDir = path.join(localRoot, 'Programs', V2_INSTALL_DIR_NAME);
  // agents' own work folders are kept out of AppData (2026-12-30, shared/install-channel.ts agentBase)
  const underAppData = path.relative(path.join(h, 'AppData'), localBase);
  const agentBase = underAppData.startsWith('..') || path.isAbsolute(underAppData) ? localBase : path.join(h, V2_DATA_FOLDER_NAME);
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
    leases: path.join(h, '.agentic-os', 'leases'),
  };
}

function normalizeReal(p) {
  const root = path.parse(p).root;
  const trimmed = p.length > root.length ? p.replace(/[\\/]+$/, '') : p;
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

/**
 * Resolves symlinks/junctions/8.3 names even when leaf segments do not exist yet (WP-2.5 I11):
 * walks up to the deepest existing ancestor, calls realpathSync.native, then rejoins remaining segments.
 */
export function resolveRealPath(p) {
  if (!p) return '';
  const abs = path.resolve(p);
  const tail = [];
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

export const normPath = resolveRealPath;

export function samePath(a, b) {
  return !!a && !!b && resolveRealPath(a) === resolveRealPath(b);
}

export function isSameOrSubpath(target, base) {
  if (!target || !base) return false;
  const t = resolveRealPath(target), b = resolveRealPath(base);
  if (t === b) return true;
  const sep = process.platform === 'win32' ? '\\' : '/';
  const bPrefix = b.endsWith(sep) ? b : `${b}${sep}`;
  return t.startsWith(bPrefix);
}

/**
 * Bidirectional path overlap on resolved real paths (WP-2.5 I7):
 * returns true if a === b, a is inside b, OR b is inside a.
 */
export function pathsOverlap(a, b) {
  if (!a || !b) return false;
  return isSameOrSubpath(a, b) || isSameOrSubpath(b, a);
}

function uniquePaths(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (!item || !String(item).trim()) continue;
    const key = resolveRealPath(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(path.resolve(item));
  }
  return out;
}

/**
 * Protected v1 directories derived from BOTH env.LOCALAPPDATA/APPDATA and standard home AppData paths (I11).
 */
export function protectedV1InstallDirs(env = process.env, home) {
  const h = effectiveHome(env, home);
  const envLocal = localAppDataDir(env, h);
  const stdLocal = process.platform === 'win32' ? path.join(h, 'AppData', 'Local') : envLocal;
  return uniquePaths([
    path.join(envLocal, 'Programs', 'Agentic OS'),
    path.join(stdLocal, 'Programs', 'Agentic OS'),
    path.join(envLocal, 'Programs', TRIAL_NAME),
    path.join(stdLocal, 'Programs', TRIAL_NAME),
  ]);
}

export function protectedV1LocalDirs(env = process.env, home) {
  const h = effectiveHome(env, home);
  const envLocal = localAppDataDir(env, h);
  const stdLocal = process.platform === 'win32' ? path.join(h, 'AppData', 'Local') : envLocal;
  return uniquePaths([
    path.join(envLocal, 'Agentic OS'),
    path.join(stdLocal, 'Agentic OS'),
    path.join(envLocal, TRIAL_NAME),
    path.join(stdLocal, TRIAL_NAME),
    path.join(envLocal, 'Agentic OS MCP'),
    path.join(stdLocal, 'Agentic OS MCP'),
  ]);
}

export function protectedV1ProfileDirs(env = process.env, home) {
  const h = effectiveHome(env, home);
  const envRoaming = roamingAppDataDir(env, h);
  const stdRoaming = process.platform === 'win32' ? path.join(h, 'AppData', 'Roaming') : envRoaming;
  return uniquePaths([
    path.join(envRoaming, 'Agentic OS'),
    path.join(stdRoaming, 'Agentic OS'),
    path.join(envRoaming, TRIAL_NAME),
    path.join(stdRoaming, TRIAL_NAME),
  ]);
}

export function protectedV1UserPaths(env = process.env, home) {
  const h = effectiveHome(env, home);
  const userRoot = path.join(h, '.agentic-os');
  return uniquePaths([
    path.join(userRoot, 'mcp'),
    path.join(userRoot, 'updating.json'),
    path.join(userRoot, 'gateway-status.json'),
    path.join(userRoot, 'gateway-backend.json'),
    path.join(userRoot, 'issues-inbox'),
    path.join(userRoot, 'v2'),
  ]);
}

/**
 * Enforces that a v2 path override (e.g. AOS_UPDATE_MARKER or AOS_GATEWAY_BACKEND in scripts/release-restart.mjs)
 * does not overlap v1's user-dir state, local dirs (including Agentic OS MCP), install dirs, or profile dirs (WP-2.5 J4).
 */
export function assertV2IsolatedPath(label, candidate, { env = process.env, home } = {}) {
  if (!candidate) return;
  const groups = [
    [protectedV1UserPaths(env, home), 'user-dir state'],
    [protectedV1LocalDirs(env, home), 'local directory'],
    [protectedV1InstallDirs(env, home), 'install directory'],
    [protectedV1ProfileDirs(env, home), 'Electron profile directory'],
  ];
  for (const [forbidden, kind] of groups) {
    for (const target of forbidden) {
      if (pathsOverlap(candidate, target)) {
        throw new Error(`v2 ${label} (${candidate}) overlaps v1's ${kind} (${target}).`);
      }
    }
  }
}

/**
 * Detects whether repoDir is the primary checkout on `main` or a linked worktree / non-main branch.
 * Fail-closed when git metadata is unreadable or ambiguous for v1 shell installation.
 */
export function detectCheckoutInfo(repoDir) {
  const resolvedRepo = path.resolve(repoDir);
  const primary = path.resolve(mainCheckout(resolvedRepo));
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
  const git = (args) => execFileSync('git', ['-C', resolvedRepo, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 10_000,
    windowsHide: true,
    env,
  }).trim();

  let top = '';
  let gitDir = '';
  let commonDir = '';
  let branch = '';
  let isGit = false;
  try {
    const out = git(['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir']);
    const lines = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    [top, gitDir, commonDir] = lines;
    isGit = !!top && samePath(top, resolvedRepo);
  } catch {
    isGit = false;
  }

  if (isGit) {
    try {
      branch = git(['symbolic-ref', '--short', '-q', 'HEAD']);
    } catch {
      branch = ''; // detached HEAD
    }
  }

  const isWorktree = isGit ? !samePath(gitDir, commonDir) || !samePath(resolvedRepo, primary) : false;
  return {
    repo: resolvedRepo,
    mainCheckout: primary,
    isGit,
    isWorktree,
    branch,
  };
}

/**
 * Guard enforced across EVERY release.mjs command and path override (WP-2.5 I1, I2, I5, I6, I7, I10, I11).
 * Returns { ok: true, reasons: [] } or { ok: false, reasons: string[] }.
 */
export function evaluateReleaseGuard({
  command = 'install',
  channel,
  channelExplicit = true,
  shell = false,
  invokerCheckout,
  checkout,
  repoDir,
  installDir,
  installDirExplicit = true,
  port,
  portExplicit = true,
  gatewayPort,
  gatewayPortExplicit = true,
  dataDir,
  backupsDir,
  fromDir,
  toDir,
  appExe,
  setupFileName,
  reservedPorts = V1_RESERVED_PORTS,
  env = process.env,
  home,
}) {
  const reasons = [];
  const normalizedChannel = normalizeInstallChannel(channel);
  if (!normalizedChannel) {
    reasons.push(`unknown --channel "${String(channel)}" (expected v1 or v2)`);
    return { ok: false, reasons };
  }

  const effectiveRepo = repoDir || checkout?.repo;
  const invokerIsNonMainOrWorktree = !!(invokerCheckout?.isGit && (invokerCheckout.isWorktree || invokerCheckout.branch !== 'main'));
  const sameRepoAsInvoker = !!(effectiveRepo && invokerCheckout?.repo && samePath(effectiveRepo, invokerCheckout.repo));
  const targetRequiresChannel = !!(checkout?.isGit && (checkout.isWorktree || (sameRepoAsInvoker && checkout.branch !== 'main')));

  // I5: Forgetting --channel on a linked worktree or on this checkout's non-main branch refuses every mutating release command.
  if (!channelExplicit && MUTATING_RELEASE_COMMANDS.includes(command) && targetRequiresChannel) {
    reasons.push(`--channel is required on a linked worktree or non-main branch (${checkout.isWorktree ? 'linked worktree' : `branch "${checkout.branch || 'detached HEAD'}"`}); pass --channel v2 explicitly (or run from the primary main checkout for v1).`);
  }

  const v1InstallDirs = protectedV1InstallDirs(env, home);
  const v1LocalDirs = protectedV1LocalDirs(env, home);
  const v1ProfileDirs = protectedV1ProfileDirs(env, home);
  const v1UserPaths = protectedV1UserPaths(env, home);
  const primaryCheckouts = uniquePaths([
    checkout?.isGit ? checkout.mainCheckout : undefined,
    invokerCheckout?.isGit ? invokerCheckout.mainCheckout : undefined,
  ]);
  const primaryDataDirs = uniquePaths(primaryCheckouts.map((r) => path.join(r, 'data')));
  const primaryBackupsDirs = uniquePaths(primaryCheckouts.map((r) => defaultBackupsForCheckout(r)));

  const checkDirOverlap = (label, candidate, forbiddenGroups) => {
    if (!candidate) return;
    for (const [forbidden, kind] of forbiddenGroups) {
      for (const target of forbidden) {
        if (pathsOverlap(candidate, target)) {
          reasons.push(`${label} (${candidate}) overlaps v1's ${kind} (${target}).`);
          break;
        }
      }
    }
  };

  if (normalizedChannel === 'v1') {
    if (invokerIsNonMainOrWorktree) {
      const invokerMain = invokerCheckout?.mainCheckout;
      const invokerMainBackups = invokerMain ? [defaultBackupsForCheckout(invokerMain)] : [];
      const invokerMainData = invokerMain ? [path.join(invokerMain, 'data')] : [];
      // I1 & J9: Running release.mjs from a linked worktree/non-main branch must never target its own primary checkout,
      // data, backups, v1 ports, v1 install dir/exe, or restore/rollback snapshots in v1 folders.
      if (effectiveRepo && invokerMain && samePath(effectiveRepo, invokerMain)) {
        reasons.push(`v1 "${command}" invoked from a worktree/non-main checkout refuses to target v1's primary checkout (${invokerMain}); run from the primary main checkout instead.`);
      }
      if (backupsDir && invokerMain && pathsOverlap(backupsDir, defaultBackupsForCheckout(invokerMain))) {
        reasons.push(`v1 "${command}" invoked from a worktree/non-main checkout refuses to touch v1's backups directory (${defaultBackupsForCheckout(invokerMain)}).`);
      }
      if (dataDir && invokerMain && pathsOverlap(dataDir, path.join(invokerMain, 'data'))) {
        reasons.push(`v1 "${command}" invoked from a worktree/non-main checkout refuses to touch v1's primary checkout data directory (${path.join(invokerMain, 'data')}).`);
      }
      if ((portExplicit || ['install', 'rollback', 'restore'].includes(command)) && Number.isInteger(port) && reservedPorts.includes(port)) {
        reasons.push(`v1 "${command}" invoked from a worktree/non-main checkout refuses v1 reserved port ${port} (${reservedPorts[0]}–${reservedPorts[reservedPorts.length - 1]}).`);
      }
      if (gatewayPortExplicit && Number.isInteger(gatewayPort) && gatewayPort > 0 && reservedPorts.includes(gatewayPort)) {
        reasons.push(`v1 "${command}" invoked from a worktree/non-main checkout refuses v1 reserved gateway port ${gatewayPort} (${reservedPorts[0]}–${reservedPorts[reservedPorts.length - 1]}).`);
      }
      if (appExe) {
        checkDirOverlap(`v1 "${command}" executable (from worktree)`, appExe, [
          [v1InstallDirs, 'install directory'],
          [v1LocalDirs, 'local directory'],
        ]);
      }
      if (installDir && (installDirExplicit || shell)) {
        checkDirOverlap(`v1 "${command}" install directory (from worktree)`, installDir, [
          [v1InstallDirs, 'install directory'],
          [v1LocalDirs, 'local directory'],
        ]);
      }
      const invokerSnapshotForbidden = [
        [invokerMainBackups, 'backups directory'],
        [invokerMainData, 'primary checkout data directory'],
        [v1InstallDirs, 'install directory'],
        [v1LocalDirs, 'local directory'],
        [v1ProfileDirs, 'Electron profile directory'],
      ];
      checkDirOverlap(`v1 "${command}" --from path (from worktree)`, fromDir, invokerSnapshotForbidden);
      checkDirOverlap(`v1 "${command}" --to path (from worktree)`, toDir, invokerSnapshotForbidden);
      if (shell) {
        reasons.push(`v1 --shell install is refused when invoked from a linked worktree or non-main checkout (${invokerCheckout.repo}); pass --channel v2 for side-by-side v2.`);
      }
    }

    if (shell) {
      if (!checkout?.isGit) {
        reasons.push('v1 --shell install requires a primary git checkout on branch main (git repository state could not be verified).');
      } else {
        if (checkout.isWorktree) {
          reasons.push(`v1 --shell install is refused from a linked worktree (${checkout.repo}); pass --channel v2 to build or install the side-by-side v2 shell.`);
        }
        if (checkout.branch !== 'main') {
          reasons.push(`v1 --shell install is refused on branch "${checkout.branch || 'detached HEAD'}" (only branch "main" in the primary checkout may replace v1's shell); pass --channel v2 for side-by-side v2.`);
        }
      }
    }
  }

  if (normalizedChannel === 'v2') {
    if (TRIAL_PORTS.includes(port) || TRIAL_PORTS.includes(gatewayPort)) reasons.push('A requested port is reserved by the previous trial (4890–4895).');
    // I1: v2 must never target a primary git checkout.
    if (checkout?.isGit && !checkout.isWorktree) {
      reasons.push(`v2 "${command}" refuses to target a primary git checkout (${effectiveRepo}); run v2 only against a linked worktree or isolated copy.`);
    } else if (effectiveRepo && invokerCheckout?.isGit && samePath(effectiveRepo, invokerCheckout.mainCheckout)) {
      reasons.push(`v2 "${command}" refuses to target v1's primary checkout (${invokerCheckout.mainCheckout}).`);
    }

    // I2, I7, I10, I11: bidirectional install directory overlap + fixed destination for v2 --shell.
    if (installDir) {
      for (const v1Dir of v1InstallDirs) {
        if (pathsOverlap(installDir, v1Dir)) {
          reasons.push(`v2 install directory (${installDir}) overlaps v1's install directory (${v1Dir}).`);
          break;
        }
      }
      for (const v1Local of v1LocalDirs) {
        if (pathsOverlap(installDir, v1Local)) {
          reasons.push(`v2 install directory (${installDir}) overlaps v1's local directory (${v1Local}).`);
          break;
        }
      }
      if (shell) {
        const expectedV2Install = v2ChannelPaths(env, home).installDir;
        if (!samePath(installDir, expectedV2Install)) {
          reasons.push(`v2 --shell uses a fixed installation directory (${expectedV2Install}); custom --install-dir (${installDir}) is refused.`);
        }
      }
    }

    // I6, I7, I11: app executable check.
    if (appExe) {
      for (const v1Dir of v1InstallDirs) {
        if (pathsOverlap(appExe, v1Dir)) {
          reasons.push(`v2 executable (${appExe}) overlaps v1's install directory (${v1Dir}).`);
          break;
        }
      }
    }

    if (Number.isInteger(port) && reservedPorts.includes(port)) {
      reasons.push(`v2 service port ${port} collides with v1's reserved port range (${reservedPorts[0]}–${reservedPorts[reservedPorts.length - 1]}); use ${V2_SERVICE_PORT} or another non-v1 port.`);
    }
    if (Number.isInteger(gatewayPort) && gatewayPort > 0 && reservedPorts.includes(gatewayPort)) {
      reasons.push(`v2 gateway port ${gatewayPort} collides with v1's reserved port range (${reservedPorts[0]}–${reservedPorts[reservedPorts.length - 1]}); use 0 (off) or ${V2_GATEWAY_PORT}.`);
    }

    const v2ForbiddenAll = [
      [primaryDataDirs, 'primary checkout data directory'],
      [primaryBackupsDirs, 'backups directory'],
      [v1LocalDirs, 'local directory'],
      [v1InstallDirs, 'install directory'],
      [v1ProfileDirs, 'Electron profile directory'],
      [v1UserPaths, 'user-dir state'],
    ];

    // I6, I7, I11, J9: data, backups, --from (restore), and --to (rollback) checks across all commands (bidirectional).
    checkDirOverlap('release repository', effectiveRepo, [[v1LocalDirs, 'local directory'], [v1InstallDirs, 'install directory'], [v1ProfileDirs, 'profile directory'], [v1UserPaths, 'user-dir state']]);
    checkDirOverlap('v2 data directory', dataDir, v2ForbiddenAll);
    checkDirOverlap('v2 backups directory', backupsDir, v2ForbiddenAll);
    checkDirOverlap('v2 --from path', fromDir, v2ForbiddenAll);
    checkDirOverlap('v2 --to path', toDir, v2ForbiddenAll);

    // WP-2.5 J4: centralized check over every path-carrying environment variable.
    for (const varName of V2_ISOLATED_PATH_ENV_VARS) {
      const raw = env?.[varName]?.trim();
      if (!raw) continue;
      checkDirOverlap(`v2 environment variable ${varName}`, path.resolve(raw), v2ForbiddenAll);
    }

    if (setupFileName && /^Agentic-OS-Setup-.*\.exe$/i.test(setupFileName)) {
      reasons.push(`v2 channel refuses to run v1 installer "${setupFileName}"; expected ${V2_ARTIFACT_PREFIX}-*.exe.`);
    }
    if (shell && setupFileName && !new RegExp(`^${V2_ARTIFACT_PREFIX}-.*\\.exe$`, 'i').test(setupFileName)) {
      reasons.push(`v2 channel requires an installer matching ${V2_ARTIFACT_PREFIX}-*.exe (got "${setupFileName}").`);
    }
  }

  return reasons.length ? { ok: false, reasons } : { ok: true, reasons: [] };
}

export function assertSafeReleaseTarget(options) {
  const verdict = evaluateReleaseGuard(options);
  if (!verdict.ok) {
    throw new Error(`side-by-side release guard blocked this operation:\n${verdict.reasons.map((r) => `  - ${r}`).join('\n')}`);
  }
}

/** Backwards-compatible aliases for install-focused callers/tests. */
export const evaluateShellInstallGuard = evaluateReleaseGuard;
export const assertSafeShellInstallTarget = assertSafeReleaseTarget;

/**
 * Channel-aware check-receipt destination (WP-2.5 J10 / overnight check-receipt isolation):
 * - Explicit AGENTIC_OS_BACKUPS always wins (preserves test sandboxes and CI overrides).
 * - Linked worktrees, non-`main` branches, or `LATTICE_INSTALL_CHANNEL=v2` route check receipts into
 *   v2's own backups directory (`%LOCALAPPDATA%\Lattice Aspect\backups\records\checks`).
 * - Primary checkout on `main` (v1) keeps its existing `<main>-Backups/records/checks` destination.
 */
export function checkReceiptsBackupsDir(repoDir, env = process.env, home) {
  if (env?.AGENTIC_OS_BACKUPS?.trim()) {
    return path.resolve(env.AGENTIC_OS_BACKUPS.trim());
  }
  const channel = resolveInstallChannel({ env });
  const checkout = detectCheckoutInfo(repoDir);
  if (channel === 'v2' || (checkout.isGit && (checkout.isWorktree || checkout.branch !== 'main'))) {
    return v2ChannelPaths(env, home).backups;
  }
  return defaultBackups(env, repoDir);
}
