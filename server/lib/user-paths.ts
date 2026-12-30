import os from 'node:os';
import path from 'node:path';
import { resolveInstallChannel, v2ChannelPaths } from '../../shared/install-channel.js';

/**
 * Where every per-user thing lives (upgrade plan 1.10, 2026-11-10; docs/MODULES.md, "Per-user paths"). One answer for
 * the app: what the caller set, then the environment, then data/config.json, then a default. No default names a drive,
 * a user or a folder of the first owner's PC: each is worked out from the home folder, %LOCALAPPDATA%, the system's
 * temp folder or the app's own folder.
 *
 * Two per-user folders exist, for a reason each. `<home>/.agentic-os` holds what plain scripts and the MCP gateway
 * share with the app (the heavy-job leases, the "updating" marker, the gateway's own files): it is never under
 * %LOCALAPPDATA%, which the Claude desktop app redirects for the sessions it starts. `%LOCALAPPDATA%\Agentic OS` holds
 * bulk the app alone uses (attachments; teammates' worktrees too, except in the released app, see agentDir). The first is not a setting: scripts/job-lease.mjs and
 * scripts/release-restart.mjs work it out the same way without reading the configuration, and the two must agree;
 * AOS_LEASES_DIR and AOS_UPDATE_MARKER, which those scripts also read, move its two files. The issues drop folder
 * (2026-11-20, issues/drop-folder.ts) is there too, for the sessions outside the app that write into it, and
 * scripts/file-issues.mjs works it out the same way; AOS_ISSUES_INBOX moves it.
 */

export type PathSource = 'caller' | 'environment' | 'config' | 'default';

/** The settings of data/config.json that name a folder. */
export interface PathSettings {
  vaultPath?: string;
  paths?: { backups?: string; temp?: string };
  teams?: { worktreeRoot?: string };
  attachments?: { root?: string };
}

export interface UserPathsInput {
  /** The app's own folder (where its package.json is). */
  appRoot: string;
  /** The folder the default data folder sits in: the repository the app runs from (the app's own folder unless set). */
  repoRoot?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
  tmp?: string;
  settings?: PathSettings;
  /** What a caller sets directly (a test, the desktop shell): it wins over everything. */
  set?: { data?: string; vault?: string | null; indexes?: string; worktrees?: string; attachments?: string; backups?: string; temp?: string; vaultHistory?: string };
}

export interface UserPaths {
  /** Operational data: AGENTIC_OS_DATA, else <repository>/data. Never from data/config.json, which lives in it. */
  data: string;
  /** The vault as named (vaultPath, AGENTIC_OS_VAULT), or null: there is no default vault. Whether it exists is the loader's check. */
  vault: string | null;
  /** Rebuildable graph outputs: AGENTIC_OS_INDEXES, else <app>/indexes. */
  indexes: string;
  /** The user's home folder the per-user paths are worked out from: the caller's home, else the operating system's
   * (os.homedir(), which follows USERPROFILE on Windows). The one-click setup's default folders go under it (2026-11-22). */
  home: string;
  /** <home>/.agentic-os: shared with the scripts and the gateway; not a setting (see above). */
  userDir: string;
  /** The heavy-job leases: AOS_LEASES_DIR, else <userDir>/leases. */
  leases: string;
  /** The marker an install writes while the app is down: AOS_UPDATE_MARKER, else <userDir>/updating.json. */
  updateMarker: string;
  /** The MCP gateway's own folder (its registry and events): <userDir>/mcp. */
  gateway: string;
  /** The issues drop folder (2026-11-20): AOS_ISSUES_INBOX, else <userDir>/issues-inbox. */
  issuesInbox: string;
  /** %LOCALAPPDATA%\Agentic OS: bulk the app alone uses. */
  localDir: string;
  /** Teammates' git worktrees: teams.worktreeRoot, AGENTIC_OS_WORKTREES, else <agentDir>/worktrees. */
  worktrees: string;
  /** The folders of agents made without a project (2026-12-23): AGENTIC_OS_WORK, else <agentDir>/work. Not the system's temp
   * folder, which Windows may empty. */
  work: string;
  /** Files attached to conversations: attachments.root, AGENTIC_OS_ATTACHMENTS, else <localDir>/attachments. */
  attachments: string;
  /** Snapshots and restore points: paths.backups, AGENTIC_OS_BACKUPS, else a folder beside the app's own, named after it. */
  backups: string;
  /** Scratch space for the app's own jobs: paths.temp, AGENTIC_OS_TEMP, else the system's temp folder. */
  temp: string;
  /**
   * The vault's history store (upgrade plan 2.0, 2026-11-10): the versions the app keeps before it changes a vault note,
   * and who changed what, when and why. App state, so it lives with the data (<data>/vault-history), never in the vault.
   */
  vaultHistory: string;
  /** Where each answer came from. */
  from: Record<'data' | 'vault' | 'indexes' | 'leases' | 'updateMarker' | 'issuesInbox' | 'worktrees' | 'attachments' | 'backups' | 'temp' | 'vaultHistory', PathSource>;
}

const named = (v: string | null | undefined): v is string => typeof v === 'string' && v.trim().length > 0;

/** %LOCALAPPDATA%, or where Windows puts it under the home folder when the variable is not set. */
export function localAppData(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  return named(env.LOCALAPPDATA) ? env.LOCALAPPDATA : path.join(home, 'AppData', 'Local');
}
/** <home>/.agentic-os. */
export function userDir(home: string = os.homedir()): string {
  return path.join(home, '.agentic-os');
}
/** %LOCALAPPDATA%\Agentic OS (v1), %LOCALAPPDATA%\Lattice Aspect (v2), or AGENTIC_OS_LOCAL_DIR. */
export function localDir(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  if (named(env.AGENTIC_OS_LOCAL_DIR) && path.isAbsolute(env.AGENTIC_OS_LOCAL_DIR)) return path.resolve(env.AGENTIC_OS_LOCAL_DIR);
  if (resolveInstallChannel({ env }) === 'v2') return v2ChannelPaths(env, home).localBase;
  return path.join(localAppData(env, home), 'Agentic OS');
}
/**
 * Where agents get folders of their own to work in. The released app keeps them in <home>/Lattice Aspect, beside the models
 * (2026-12-30): Codex 0.180 refuses to write-sandbox any folder under AppData ("no writable root capability SIDs"),
 * so a Codex agent there could run nothing without asking. A localDir someone moved is used as it is.
 */
export function agentDir(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  const local = localDir(env, home);
  if (resolveInstallChannel({ env }) !== 'v2') return local;
  const v2 = v2ChannelPaths(env, home);
  return path.resolve(local).toLowerCase() === path.resolve(v2.localBase).toLowerCase() ? v2.agentBase : local;
}
export const defaultWorktreesRoot = (env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string => path.join(agentDir(env, home), 'worktrees');
/** Where the worktrees were by default before: those made there stay there and stay the app's (WorktreeService). */
export function earlierWorktreesRoots(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string[] {
  const before = path.join(localDir(env, home), 'worktrees');
  return before === defaultWorktreesRoot(env, home) ? [] : [before];
}
export const defaultAttachmentsRoot = (env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string => path.join(localDir(env, home), 'attachments');
/** Beside the app's own folder and named after it: C:\Apps\Agentic-OS keeps its backups in C:\Apps\Agentic-OS-Backups. */
export const defaultBackupsRoot = (appRoot: string): string => path.join(path.dirname(path.resolve(appRoot)), `${path.basename(path.resolve(appRoot))}-Backups`);

/** The first of the candidates that names something, with where it came from. */
function pick(candidates: Array<[string | null | undefined, PathSource]>, fallback: string): { value: string; from: PathSource } {
  for (const [value, from] of candidates) if (named(value)) return { value: path.resolve(value), from };
  return { value: path.resolve(fallback), from: 'default' };
}

/** The data folder alone: it is needed before data/config.json, which lives in it, can be read. */
export function dataFolder(input: Pick<UserPathsInput, 'appRoot' | 'repoRoot' | 'env' | 'home' | 'set'>): { value: string; from: PathSource } {
  const env = input.env ?? process.env;
  const home = input.home ?? os.homedir();
  const fallback = resolveInstallChannel({ env }) === 'v2'
    ? v2ChannelPaths(env, home).data
    : path.join(input.repoRoot ?? input.appRoot, 'data');
  return pick([[input.set?.data, 'caller'], [env.AGENTIC_OS_DATA, 'environment'], [env.AGENTIC_OS_DATA_DIR, 'environment']], fallback);
}

export function userPaths(input: UserPathsInput): UserPaths {
  const env = input.env ?? process.env, home = input.home ?? os.homedir(), s = input.settings ?? {}, set = input.set ?? {};
  const channel = resolveInstallChannel({ env });
  const v2 = channel === 'v2' ? v2ChannelPaths(env, home) : undefined;
  const sharedUserRoot = userDir(home);
  const root = v2 ? v2.userBase : sharedUserRoot;
  const local = localDir(env, home);
  const data = dataFolder(input);
  const indexes = pick([[set.indexes, 'caller'], [env.AGENTIC_OS_INDEXES, 'environment']], path.join(v2 ? local : input.appRoot, 'indexes'));
  // the vault as it has always been chosen: the first of the three that is set at all, even to nothing (which means none)
  const vaultNamed: Array<[string | null | undefined, PathSource]> = [[set.vault, 'caller'], [env.AGENTIC_OS_VAULT, 'environment'], [s.vaultPath, 'config']];
  const chosen = vaultNamed.find(([v]) => v !== undefined && v !== null), vault = chosen && named(chosen[0]) ? chosen : undefined;
  // the scripts that own these two take only a full path from the environment, so the answer here does too
  const full = (v: string | undefined) => (named(v) && path.isAbsolute(v) ? v : undefined);
  // Machine-wide heavy-job leases stay shared at <home>/.agentic-os/leases across v1 and v2 by design.
  const leases = pick([[full(env.AOS_LEASES_DIR), 'environment']], path.join(sharedUserRoot, 'leases'));
  const updateMarker = pick([[full(env.AOS_UPDATE_MARKER), 'environment']], path.join(root, 'updating.json'));
  // the same for the drop folder: scripts/file-issues.mjs, which agents run, works it out without the configuration
  const issuesInbox = pick([[full(env.AOS_ISSUES_INBOX), 'environment']], path.join(root, 'issues-inbox'));
  const gatewayDir = full(env.AOS_GATEWAY_DIR) ? path.resolve(env.AOS_GATEWAY_DIR!) : path.join(root, 'mcp');
  const worktrees = pick([[set.worktrees, 'caller'], [env.AGENTIC_OS_WORKTREES, 'environment'], [s.teams?.worktreeRoot, 'config']], defaultWorktreesRoot(env, home));
  const work = pick([[env.AGENTIC_OS_WORK, 'environment']], path.join(agentDir(env, home), 'work'));
  const attachments = pick([[set.attachments, 'caller'], [env.AGENTIC_OS_ATTACHMENTS, 'environment'], [s.attachments?.root, 'config']], path.join(local, 'attachments'));
  const backups = pick([[set.backups, 'caller'], [env.AGENTIC_OS_BACKUPS, 'environment'], [s.paths?.backups, 'config']], v2 ? v2.backups : defaultBackupsRoot(input.appRoot));
  const temp = pick([[set.temp, 'caller'], [env.AGENTIC_OS_TEMP, 'environment'], [s.paths?.temp, 'config']], input.tmp ?? os.tmpdir());
  // with the data unless a caller names its own (a test); it follows the data folder wherever that came from
  const vaultHistory = named(set.vaultHistory) ? { value: path.resolve(set.vaultHistory), from: 'caller' as PathSource } : { value: path.join(data.value, 'vault-history'), from: data.from };
  return {
    data: data.value, vault: vault ? path.resolve(vault[0] as string) : null, indexes: indexes.value,
    home: path.resolve(home), userDir: root, leases: leases.value, updateMarker: updateMarker.value, gateway: gatewayDir, issuesInbox: issuesInbox.value,
    localDir: local, worktrees: worktrees.value, work: work.value, attachments: attachments.value, backups: backups.value, temp: temp.value, vaultHistory: vaultHistory.value,
    from: { data: data.from, vault: vault ? vault[1] : 'default', indexes: indexes.from, leases: leases.from, updateMarker: updateMarker.from, issuesInbox: issuesInbox.from, worktrees: worktrees.from, attachments: attachments.from, backups: backups.from, temp: temp.from, vaultHistory: vaultHistory.from },
  };
}
