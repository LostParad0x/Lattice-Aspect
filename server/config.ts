import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultGrokBinary } from './agents/managed/crew-binaries.js';
import { defaultHermesBinary } from './agents/managed/hermes-binary.js';
import { privateModelUrl } from '../shared/local-runtimes.js';
import { resolveEndpoints, type LocalEndpointConfig } from './local/endpoints.js';
import { resolveNewsConfig, type NewsConfig } from './home/news.js';
import { resolveModules, type ModuleId, type ModuleOffReason, type ModuleSwitches } from '../shared/modules.js';
import { dataFolder, userPaths, type UserPaths } from './lib/user-paths.js';
import { assertV2RuntimeIsolation, channelProfile, resolveInstallChannel } from '../shared/install-channel.js';
import { makeOwnerOnlyFolder } from './lib/folder-access.js';
import { GIT_BIN_ENV } from './lib/git-safety.js';
import { configFilePath, freshConfig, readConfigFile, readsAsNewInstall } from './config/file.js';
import { v0LocalEndpoints } from './config/legacy-v0.js';
import { recordOrigin } from './config/origin.js';
import { writeJsonAtomic } from './store.js';
import type { ConfigFile } from './config/schema.js';
import { historyLimits, type VaultHistoryLimits } from './vault/history.js';
import { resolveVaultLayout, type VaultLayout } from './vault/layout.js';
import { resolveVaultLayout as resolveVaultAreas, type VaultLayout as VaultAreaLayout } from '../shared/vault-areas.js';

export interface ComputeDockerConfig {
  enabled?: boolean;
  binaryPath?: string;
  localDaemonEndpoint?: string;
  dockerContext?: string;
  defaultImageDigest?: string;
  memoryLimit?: string;
  cpuLimit?: string;
  allowedImages?: string[];
  maxTtlSeconds?: number;
}

export interface ComputeGcpWorkloadChannelConfig {
  loopbackPort?: number;
  bearerTokenEnv?: string;
}

export interface ComputeGcpConfig {
  enabled?: boolean;
  projectId?: string;
  zone?: string;
  defaultMachineType?: string;
  allowedMachineTypes?: string[];
  accessTokenEnv?: string;
  acknowledgeNoGcpHardDollarCap?: boolean;
  maxValidationBudgetUsd?: number;
  workloadChannel?: ComputeGcpWorkloadChannelConfig;
  maxTtlSeconds?: number;
}

export interface ComputeConfig {
  docker?: ComputeDockerConfig;
  gcp?: ComputeGcpConfig;
}

/**
 * The service's configuration (the shape of data/config.json is server/config/schema.ts; its version and migrations
 * are server/config/migrations.ts; where each per-user folder is, server/lib/user-paths.ts; docs/MODULES.md).
 */
export interface AppConfig {
  /** Where this app is installed (built client, fixtures). Never overridden. */
  appRoot: string;
  /** Only the standalone desktop shell using its own installed service enables the public update channel. */
  releaseInstall?: boolean;
  releaseUpdateChecks?: boolean;
  /** Repository the seeded "Agentic OS" project points at (defaults to appRoot). */
  repoRoot: string;
  dataDir: string;
  /** Rebuildable raw Graphify outputs for other repositories (never written into those repositories). */
  indexesDir: string;
  host: string;
  port: number;
  clientDevPort: number;
  /**
   * Whether the dev page on clientDevPort (Vite, npm run dev) is one of this service's own pages: its Host and Origin are
   * admitted only then (security review 6.3, M2, 2026-11-11). Set by server/index.ts --dev-client, which npm run dev:server
   * passes, or AGENTIC_OS_DEV_CLIENT=1. Off for npm start and the desktop app, where nothing of the app's is on that port and
   * another program could serve a page there.
   */
  devClient: boolean;
  /**
   * The remote door's listener (2026-10-22), also on 127.0.0.1 and only while the owner has it switched on:
   * AGENTIC_OS_REMOTE_PORT, or the service port + 2 (4873 for the real app, 4874 for the stand-in on 4872).
   */
  remotePort: number;
  /** Canonical Obsidian vault (read-only unless memory.canonicalWritesEnabled). None unless configured. */
  vaultPath: string | null;
  /** Whose workspace this is: "ownerName" in data/config.json or AGENTIC_OS_OWNER. Unset on a new PC. */
  ownerName: string | null;
  /** Show the Aura and Nova MCP readiness (the owner's own remote agents): "remoteAgents": true in data/config.json. */
  remoteAgents: boolean;
  /** Filesystem roots the service may read on behalf of the client (vault, repo, registered project roots). */
  roots: string[];
  memory: {
    /** Canonical vault writes stay disabled until the write path is verified end-to-end. */
    canonicalWritesEnabled: boolean;
    scratchVaultDir: string;
  };
  providers: {
    claudeBinary: string;
    codexBinary: string;
    /** OpenCode ACP: a direct native executable, never a command wrapper or JavaScript launcher. */
    opencodeBinary?: string;
    /** Nebula's Antigravity CLI (2026-10-25). */
    antigravityBinary?: string;
    /** The Grok CLI and the Cursor Agent CLI, by full path (2026-11-04: bare `agent` is Grok's, never Cursor's). */
    grokBinary?: string;
    cursorBinary?: string;
    /** Hermes Agent for Local · Hermes (WP11b, 2026-11-04): `hermes acp` is started from it. */
    hermesBinary?: string;
    /** git by its full path (security review 6.3, 2026-11-11), when it is not a git.exe on an absolute PATH entry: lib/git-safety.ts
     * gitExecutable, which reads it as AGENTIC_OS_GIT_BIN. */
    gitBinary?: string;
    /** Managed CLI sessions are only started when the user confirms in the UI. */
    allowManagedSessions: boolean;
    /** Selected only after explicit authentication/billing authorization. No credential material is stored here. */
    claudeManagedAuth?: 'blocked' | 'api-key-approved' | 'provider-approved';
    /** Non-secret metadata recorded with the separately authorized first-party provider route. */
    claudeManagedRoute?: { apiProvider: 'firstParty'; apiKeySource: 'none'; tokenSource: string } | { apiProvider: 'firstParty'; credential: 'subscription-oauth'; subscriptionType: 'Claude Max' | 'Claude Pro' | 'Claude Ultra' } | { apiProvider: 'firstParty'; credential: 'subscription-oauth'; selection: 'claude.ai' };
    /** The app's own chooser marker, valid only when it exactly repeats the selected Claude subscription route. */
    claudeManagedRouteChoice?: { choice: 'subscription'; route: { apiProvider: 'firstParty'; credential: 'subscription-oauth'; subscriptionType: 'Claude Max' | 'Claude Pro' | 'Claude Ultra' } | { apiProvider: 'firstParty'; credential: 'subscription-oauth'; selection: 'claude.ai' } };
    claudeProfile?: { home: string; userHome: string; tempDir: string; executableSha256: string };
    codexManagedRoute?: { account: 'chatgpt' | 'apiKey'; modelProvider: 'openai' };
    /**
     * Codex's account/rateLimits/read for the usage row (P4, 2026-11-05): an account call, no turn. Off until the owner’s OK for
     * the first real call; "providers": { "codexAccountUsage": true } in data/config.json turns it on.
     */
    codexAccountUsage?: boolean;
    /** Explicit host-owned disposable first-use profile; never read from inherited provider settings. */
    codexTrial?: { home: string; workDir: string; executableSha256: string; windowsSandbox?: 'unelevated' };
  };
  graphify: {
    binary: string;
  };
  /**
   * Handoffs, the outbox, attention and usage (2026-10-04). Off means nothing is sent from the outbox and its pages are
   * hidden; history stays on disk. Set "orchestration": { "enabled": false } in data/config.json, or
   * AGENTIC_OS_ORCHESTRATION=off, and restart. Unattended sends cannot be turned on here (orchestration/grants.ts).
   */
  orchestration: {
    enabled: boolean;
  };
  /**
   * Live Activity (2026-10-07): observing what sessions do with files and commands, read from their transcripts. Off
   * means nothing is collected and its panels say so. "activity": { "enabled": false } in data/config.json, or
   * AGENTIC_OS_ACTIVITY=off. retentionHours (1 to 168, default 24) bounds what is kept in data/activity/ and the longest
   * window the feed answers (168 offers Live Activity's 7-day window; raised from 72 on 2026-11-03, the default unchanged).
   */
  activity: {
    enabled: boolean;
    retentionHours: number;
  };
  /**
   * Team Workspaces (2026-10-10): where editing teammates' own git worktrees live (default
   * %LOCALAPPDATA%\Agentic OS\worktrees, outside every project). "teams": { "worktreeRoot": "…" } in data/config.json.
   */
  teams: {
    worktreeRoot?: string;
  };
  /**
   * Attachments (2026-11-07, server/attachments/store.ts): where files attached to a conversation are kept (default
   * %LOCALAPPDATA%\Agentic OS\attachments, outside every project, the app's data and its code, so an agent's read-only
   * grant never reaches anything else). "attachments": { "root": "…" } in data/config.json, or AGENTIC_OS_ATTACHMENTS.
   * Their records stay in data/attachments/. Optional: configurations made before it read the default.
   */
  attachments?: {
    root?: string;
  };
  /**
   * Local models (WP11, 2026-11-04, docs/LOCAL-MODELS.md): the Strata server the Local runtime talks to, loopback only,
   * and the name of the environment variable that holds its API key (the key itself is never stored or read from Strata's
   * files). "local": { "strataUrl": "http://127.0.0.1:8081", "keyEnv": "STRATA_API_KEY" } in data/config.json, or
   * AGENTIC_OS_STRATA_URL. Optional: configurations made before it read the defaults.
   * WP11c (2026-11-04): "local": { "endpoints": [...] } names each server with its launcher (server/local/endpoints.ts);
   * strataUrl is then the first endpoint's address, kept for the code that still reads one.
   */
  local?: {
    strataUrl: string;
    keyEnv: string;
    /** Set in data/config.json or AGENTIC_OS_STRATA_URL: the usage list then shows the Local row. */
    configured?: boolean;
    /** Local · Hermes (WP11b, 2026-11-04): the model server the owner’s Hermes calls, for disclosure only (permissions, the
     * effective policy, the usage row); Agentic OS never calls it. Loopback or a private address on his own LAN only
     * (the owner, 2026-11-04: an outbound call to a model server on his own LAN is allowed); anything else is ignored. */
    hermesModelUrl?: string;
    /** WP11c (2026-11-04): the named endpoints, resolved, and why any entry was dropped. None unless the file or the
     * environment names one (upgrade plan 1.10); a config.json from before versions is read with the two it was written
     * against (config/legacy-v0.ts). */
    endpoints?: LocalEndpointConfig[];
    endpointProblems?: string[];
  };
  /**
   * The app's own model jobs (WP11, 2026-11-04): "jobs": { "summaries": "local" } has the Local runtime write a project's
   * "Where it stands"; anything else, or nothing, keeps Claude (the default, unchanged).
   */
  jobs?: {
    summaries: 'claude' | 'local';
  };
  /**
   * AI news on the Home screen (2026-11-07, server/home/news.ts): the one outbound fetch the service makes for itself.
   * Off until "news": { "enabled": true } is in data/config.json; "feeds": [{ "name", "url" }] replaces the default list
   * (https only), "refreshMinutes" (15 to 1440, default 60) the schedule. Optional: configurations made before it read
   * the defaults, with the news off.
   */
  news?: NewsConfig;
  /**
   * The optional modules (upgrade plan 1.10, 2026-11-10; shared/modules.ts, docs/MODULES.md): which are on. All of them
   * unless "modules": { "news": false } in data/config.json or AGENTIC_OS_MODULES_OFF=news,graph names one. Optional:
   * a configuration made without it has every module on.
   */
  modules?: ModuleSwitches;
  /** Why each module that is off is off (upgrade plan 5.2): the file, a new install, AGENTIC_OS_MODULES_OFF, or a module
   * it needs. GET /api/health and Settings › Modules say it. */
  moduleReasons?: Partial<Record<ModuleId, ModuleOffReason>>;
  /**
   * The vault service (upgrade plan 2.0 and 2.1, 2026-11-10; server/vault.ts): how much of each note's history the app
   * keeps before it changes a vault note, "vault": { "history": { "maxVersions": 50, "maxBytes": 268435456 } }, and where
   * things are in the vault, "vault": { "layout": { "projects": "...", "decisions": "...", "timeline": "...",
   * "essentials": [...] } } (vault/layout.ts; the default is today's folder names). Optional: a configuration made
   * without it reads the defaults.
   */
  vault?: {
    history: VaultHistoryLimits;
    layout?: VaultLayout;
    /** The context pack a new agent is given (upgrade plan 2.2, agents/managed/context-pack.ts). On unless
     * "vault": { "contextPack": false } in data/config.json switches it off. */
    contextPack?: boolean;
    /** The vault tools an agent the app runs is given for its turns (upgrade plan 2.3, vault/agent-tools.ts). On unless
     * "vault": { "tools": false } in data/config.json switches them off. */
    tools?: boolean;
  };
  /** Where every per-user folder is, and where each answer came from (lib/user-paths.ts). */
  paths?: UserPaths;
  /**
   * Live usage through the sign-in each tool already holds (upgrade plan, 2026-11-10; server/platform/signin/): one
   * switch per provider, all off unless "usage": { "storedSignIn": { "claude": true } } is in data/config.json. Set from
   * Settings (POST /api/platform/usage/signin), which writes the file and this object together.
   */
  usage?: {
    removedCursorSetting?: boolean;
    storedSignIn: { claude: boolean; codex: boolean; grok: boolean; cursor: boolean; antigravity: boolean };
  };
  /**
   * Issues and Releases' own settings (2026-11-20). `dropFolder`: whether the service reads the issues drop folder
   * (issues/drop-folder.ts; the owner, 2026-11-20), on unless "issues": { "dropFolder": false } is in
   * data/config.json. Set from Settings › Issues and Releases (POST /api/issues/drop-folder/switch), which writes the file
   * and this object together. Only while the issues module is on. Optional: a configuration made without it reads it as on.
   */
  issues?: {
    dropFolder: boolean;
  };
  /**
   * Optional explicit owner configuration for WP-7 / R14 ephemeral compute drivers (local Docker and sanctioned
   * Google Cloud Compute Engine). Read only when `LATTICE_NATIVE_COMPUTE` is explicitly enabled; absent or disabled
   * leaves both drivers truthfully unavailable with zero launches or outbound calls.
   */
  compute?: ComputeConfig;
  /** data/config.json as it was read: whether it exists, the version it declares (0 for none) and what was wrong with
   * it, one line per key. Shown by GET /api/health. */
  configFile?: { exists: boolean; version: number; problems: string[] };
  /**
   * Which vault folders are essentials and which hold project notes (upgrade plan 1.0, shared/vault-areas.ts): what an
   * agent's default scope is read from. "vaultLayout": { "essentials": [{ "path", "part" }], "projects": [{ "folder",
   * "suffix"? }] } in data/config.json replaces the default (today's layout) whole. Optional: configurations made before
   * it read the default.
   */
  vaultLayout?: VaultAreaLayout;
  /** What was wrong with "vaultLayout", said once at start; each dropped entry narrows what agents see, never widens it. */
  vaultLayoutProblems?: string[];
}

/** The address the Local runtime falls back to when a configuration names an endpoint list of none and something still
 * asks for one address (a summary job set to "local", a Local agent made earlier): Strata's own default port. Nothing
 * calls it on an install that set nothing up. WP11 had 18500, the Strata desktop app's own runtime (docs/LOCAL-MODELS.md §1). */
export const DEFAULT_STRATA_URL = 'http://127.0.0.1:8081';

/** The longest Live Activity retention (and so window) the config accepts: 7 days (2026-11-03). */
export const MAX_RETENTION_HOURS = 168;

const here = path.dirname(fileURLToPath(import.meta.url));

export function findRepoRoot(): string {
  let dir = here;
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
    dir = path.dirname(dir);
  }
  return process.cwd();
}

/** WP11c: the endpoints (an explicit list, else one address set the WP11 way, else `fallback`) and strataUrl as the first's
 * address. configured: the file or the environment set something up for Local (the usage list then shows its rows). */
function localEndpoints(over: Partial<NonNullable<AppConfig['local']>> | undefined, file: ConfigFile['local'], fallback: readonly LocalEndpointConfig[]) {
  const url = over?.strataUrl ?? process.env.AGENTIC_OS_STRATA_URL ?? file?.strataUrl;
  const { endpoints, problems } = over?.endpoints ? { endpoints: over.endpoints, problems: [] } : resolveEndpoints(file?.endpoints, url, fallback);
  return { strataUrl: String(url ?? endpoints[0]?.baseUrl.replace(/\/v1$/, '') ?? DEFAULT_STRATA_URL), endpoints, ...(problems.length ? { endpointProblems: problems } : {}) };
}

/**
 * The configuration for this run: what the caller sets, then the environment, then data/config.json, then the defaults.
 * The file is read at this build's version in memory and checked key by key (config/file.ts); it is never written
 * here, except on a real start that finds none (a versioned one is written then). A config.json from before versions
 * existed is read as it was written, down to the local model servers it implied, only in the first owner's earlier data
 * folder or another install from before 2026-11-26 (config/origin.ts, who is recorded as what: docs/MODULES.md); a new
 * install is given none of his setup, whatever its file says or leaves out.
 */
export function loadConfig(overrides: Partial<AppConfig> = {}, opts: { ownerOnlyData?: boolean } = {}): AppConfig {
  const appRoot = findRepoRoot();
  const repoRoot = overrides.repoRoot ?? appRoot;
  const set = { data: overrides.dataDir, vault: overrides.vaultPath, indexes: overrides.indexesDir, worktrees: overrides.teams?.worktreeRoot, attachments: overrides.attachments?.root };
  const channel = resolveInstallChannel({ env: process.env });
  const profile = channelProfile(channel);
  const dataDir = dataFolder({ appRoot, repoRoot, set }).value;
  // WP-2.5 I8: verify v2 dataDir and repoRoot BEFORE creating or opening any data directory on disk.
  if (channel === 'v2') {
    const earlyPort = overrides.port ?? (process.env.AGENTIC_OS_PORT ? Number(process.env.AGENTIC_OS_PORT) : undefined);
    const earlyDevPort = overrides.clientDevPort ?? (process.env.AGENTIC_OS_CLIENT_DEV_PORT ? Number(process.env.AGENTIC_OS_CLIENT_DEV_PORT) : profile.defaultClientDevPort);
    assertV2RuntimeIsolation({
      channel: 'v2',
      repoDir: repoRoot,
      dataDir,
      indexesDir: overrides.indexesDir,
      port: earlyPort,
      clientDevPort: earlyDevPort,
      env: process.env,
    });
  }
  // This is where a data folder is first made. On a real start (ownerOnlyData: start.ts, the desktop shell) a new one is
  // left to its owner, SYSTEM and Administrators alone (security review 6.3, M3; lib/folder-access.ts): beside a checkout
  // outside the user folder it would otherwise inherit every account's grants. One that is there already is never changed.
  if (opts.ownerOnlyData && !fs.existsSync(dataDir)) {
    const made = makeOwnerOnlyFolder(dataDir);
    if (made.state === 'made' && made.why !== 'not Windows') console.warn(`[security] the data folder ${dataDir} was made, but could not be left to your account alone (${made.why}).`);
  } else fs.mkdirSync(dataDir, { recursive: true });
  // A real start records once whether this folder is the owner's earlier install (config/origin.ts), before it writes
  // anything, and a folder with no config.json is given a versioned one now (2026-11-26), so the file a person later edits
  // already says its version and the setup notes never ask anyone to write one by hand. A stand-in or the test suite
  // (AGENTIC_OS_MODULE_DEFAULTS=all) keeps starting with no file, the reading it was written against.
  if (opts.ownerOnlyData) {
    const hasFile = fs.existsSync(configFilePath(dataDir));
    recordOrigin(dataDir, hasFile);
    if (!hasFile && (process.env.AGENTIC_OS_MODULE_DEFAULTS ?? '').trim().toLowerCase() !== 'all') { try { writeJsonAtomic(configFilePath(dataDir), freshConfig()); } catch (error) { console.warn(`[config] data/config.json could not be written (${(error as NodeJS.ErrnoException).code ?? 'unknown error'}); this start reads the defaults.`); } }
  }
  const read = readConfigFile(dataDir);
  const fileCfg = read.config;
  // a git the owner named in data/config.json reaches every git look, the evidence worker's too, as the variable gitExecutable reads
  if (!process.env[GIT_BIN_ENV] && typeof fileCfg.providers?.gitBinary === 'string' && fileCfg.providers.gitBinary.trim()) process.env[GIT_BIN_ENV] = fileCfg.providers.gitBinary.trim();
  const paths = userPaths({ appRoot, repoRoot, settings: fileCfg, set });
  const indexesDir = paths.indexes;
  const vaultPath = paths.vault && fs.existsSync(paths.vault) ? paths.vault : null;
  // the two servers a version 0 file implied: only in the owner's earlier data folder (config/origin.ts), never for a
  // version 0 file anyone else writes
  const local = localEndpoints(overrides.local, fileCfg.local, read.v0 && read.legacy ? v0LocalEndpoints() : []);
  const news = overrides.news ? { config: overrides.news, problems: [] } : resolveNewsConfig(fileCfg.news);
  // upgrade plan 5.2: a new install starts from the new-install switches. Since 2026-11-26 that is every install but the
  // owner's earlier one (config/origin.ts), whose file names the modules it switches and has every other one on, as before:
  // a hand-written file that leaves "modules" out no longer switches on the Remote door or the MCP gateway.
  const modules = resolveModules(fileCfg.modules, process.env.AGENTIC_OS_MODULES_OFF, { newInstall: readsAsNewInstall(read), defaults: process.env.AGENTIC_OS_MODULE_DEFAULTS });
  const layout = overrides.vault?.layout ? { layout: overrides.vault.layout, problems: [] } : resolveVaultLayout(fileCfg.vault?.layout);
  // every problem is said once at start, by key, and the setting it names reads as not set; never guessed at
  const problems = [...read.problems, ...(local.endpointProblems ?? []), ...news.problems, ...modules.problems, ...layout.problems];
  for (const p of problems) console.warn(`[config] ${p}`);

  const extraRoots = (process.env.AGENTIC_OS_ROOTS ?? '')
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter(Boolean);

  const roots = Array.from(
    new Set([repoRoot, dataDir, indexesDir, ...(vaultPath ? [vaultPath] : []), ...(fileCfg.roots ?? []), ...extraRoots, ...(overrides.roots ?? [])].map((r) => path.resolve(r))),
  );

  const port = overrides.port ?? Number(process.env.AGENTIC_OS_PORT ?? fileCfg.port ?? profile.defaultPort);
  const clientDevPort = overrides.clientDevPort ?? (Number(process.env.AGENTIC_OS_CLIENT_DEV_PORT) || profile.defaultClientDevPort);
  // WP-2.5 I8: verify full effective v2 configuration (including fileCfg.port and resolved per-user paths).
  if (channel === 'v2') {
    assertV2RuntimeIsolation({
      channel: 'v2',
      repoDir: repoRoot,
      dataDir,
      indexesDir,
      localDir: paths.localDir,
      worktreesDir: paths.worktrees,
      attachmentsDir: paths.attachments,
      backupsDir: paths.backups,
      gatewayDir: paths.gateway,
      updateMarker: paths.updateMarker,
      issuesInbox: paths.issuesInbox,
      port,
      remotePort: overrides.remotePort ?? Number(process.env.AGENTIC_OS_REMOTE_PORT || port + 2),
      clientDevPort,
      env: process.env,
    });
  }
  const compute = resolveComputeConfig(overrides.compute, fileCfg.compute);
  return {
    appRoot,
    repoRoot,
    ...(channel === 'v2' && overrides.releaseInstall === true ? {
      releaseInstall: true, releaseUpdateChecks: fileCfg.releaseUpdateChecks !== false && !read.problems.length,
    } : {}),
    dataDir,
    indexesDir,
    host: '127.0.0.1',
    port,
    clientDevPort,
    devClient: overrides.devClient ?? process.env.AGENTIC_OS_DEV_CLIENT === '1',
    remotePort: overrides.remotePort ?? Number(process.env.AGENTIC_OS_REMOTE_PORT || port + 2),
    vaultPath,
    ownerName: (overrides.ownerName ?? process.env.AGENTIC_OS_OWNER ?? fileCfg.ownerName ?? '').trim() || null,
    remoteAgents: overrides.remoteAgents ?? fileCfg.remoteAgents === true,
    roots,
    memory: {
      scratchVaultDir: path.join(dataDir, 'scratch-vault'),
      ...(fileCfg.memory ?? {}),
      ...(overrides.memory ?? {}),
      // Canonical vault writes stay off in this build whatever data/config.json says. Turning them on is a code
      // change, made only after the canonical write path has been verified.
      canonicalWritesEnabled: overrides.memory?.canonicalWritesEnabled ?? false,
    },
    providers: {
      claudeBinary: process.env.AGENTIC_OS_CLAUDE_BIN ?? fileCfg.providers?.claudeBinary ?? 'claude',
      codexBinary: process.env.AGENTIC_OS_CODEX_BIN ?? fileCfg.providers?.codexBinary ?? 'codex',
      opencodeBinary: process.env.AGENTIC_OS_OPENCODE_BIN ?? fileCfg.providers?.opencodeBinary ?? 'opencode',
      antigravityBinary: process.env.AGENTIC_OS_AGY_BIN ?? fileCfg.providers?.antigravityBinary ?? 'agy',
      grokBinary: process.env.AGENTIC_OS_GROK_BIN ?? fileCfg.providers?.grokBinary ?? defaultGrokBinary(),
      cursorBinary: fileCfg.providers?.cursorBinary,
      hermesBinary: process.env.AGENTIC_OS_HERMES_BIN ?? fileCfg.providers?.hermesBinary ?? defaultHermesBinary(),
      ...(process.env[GIT_BIN_ENV] ?? fileCfg.providers?.gitBinary ? { gitBinary: process.env[GIT_BIN_ENV] ?? fileCfg.providers?.gitBinary } : {}),
      allowManagedSessions: fileCfg.providers?.allowManagedSessions ?? true,
      claudeManagedAuth: fileCfg.providers?.claudeManagedAuth ?? 'blocked',
      // the routes and profiles are read as they are: the runtime's own preflight checks them and fails closed
      claudeManagedRoute: fileCfg.providers?.claudeManagedRoute as AppConfig['providers']['claudeManagedRoute'],
      claudeManagedRouteChoice: fileCfg.providers?.claudeManagedRouteChoice as AppConfig['providers']['claudeManagedRouteChoice'],
      claudeProfile: fileCfg.providers?.claudeProfile as AppConfig['providers']['claudeProfile'],
      codexManagedRoute: fileCfg.providers?.codexManagedRoute as AppConfig['providers']['codexManagedRoute'],
      codexAccountUsage: fileCfg.providers?.codexAccountUsage === true,
      codexTrial: fileCfg.providers?.codexTrial as AppConfig['providers']['codexTrial'],
      ...(overrides.providers ?? {}),
    },
    graphify: {
      binary: process.env.AGENTIC_OS_GRAPHIFY_BIN ?? fileCfg.graphify?.binary ?? 'graphify',
      ...(overrides.graphify ?? {}),
    },
    orchestration: {
      enabled: overrides.orchestration?.enabled ?? (process.env.AGENTIC_OS_ORCHESTRATION === 'off' ? false : fileCfg.orchestration?.enabled !== false),
    },
    // unset unless something names one: the services then use the default under %LOCALAPPDATA%\Agentic OS (paths below)
    teams: {
      worktreeRoot: paths.from.worktrees === 'default' ? undefined : paths.worktrees,
    },
    attachments: {
      root: paths.from.attachments === 'default' ? undefined : paths.attachments,
    },
    activity: {
      enabled: overrides.activity?.enabled ?? (process.env.AGENTIC_OS_ACTIVITY === 'off' ? false : fileCfg.activity?.enabled !== false),
      retentionHours: Math.max(1, Math.min(MAX_RETENTION_HOURS, Number(overrides.activity?.retentionHours ?? fileCfg.activity?.retentionHours ?? 24) || 24)),
    },
    local: {
      ...local,
      keyEnv: String(overrides.local?.keyEnv ?? fileCfg.local?.keyEnv ?? 'STRATA_API_KEY'),
      configured: overrides.local?.configured ?? (!!overrides.local?.strataUrl || !!process.env.AGENTIC_OS_STRATA_URL || !!fileCfg.local?.strataUrl || !!fileCfg.local?.endpoints),
      ...((v) => (v ? { hermesModelUrl: v } : {}))(privateModelUrl(overrides.local?.hermesModelUrl ?? fileCfg.local?.hermesModelUrl)),
    },
    jobs: {
      summaries: (overrides.jobs?.summaries ?? fileCfg.jobs?.summaries) === 'local' ? 'local' : 'claude',
    },
    news: news.config,
    modules: overrides.modules ?? modules.modules,
    moduleReasons: overrides.modules ? (overrides.moduleReasons ?? {}) : modules.why,
    vault: {
      history: historyLimits({ ...fileCfg.vault?.history, ...overrides.vault?.history }),
      layout: layout.layout,
      ...((overrides.vault?.contextPack ?? (fileCfg.vault as { contextPack?: unknown } | undefined)?.contextPack) === false ? { contextPack: false } : {}),
      ...((overrides.vault?.tools ?? (fileCfg.vault as { tools?: unknown } | undefined)?.tools) === false ? { tools: false } : {}),
    },
    ...(overrides.vaultLayout ? { vaultLayout: overrides.vaultLayout } : vaultAreasFromFile(fileCfg.vaultLayout)),
    paths,
    usage: {
      ...(fileCfg.usage?.storedSignIn?.cursor !== undefined ? { removedCursorSetting: true } : {}),
      storedSignIn: {
        claude: fileCfg.usage?.storedSignIn?.claude === true,
        codex: fileCfg.usage?.storedSignIn?.codex === true,
        grok: fileCfg.usage?.storedSignIn?.grok === true,
        cursor: fileCfg.usage?.storedSignIn?.cursor === true,
        antigravity: fileCfg.usage?.storedSignIn?.antigravity === true,
        ...(overrides.usage?.storedSignIn ?? {}),
      },
    },
    issues: {
      dropFolder: overrides.issues?.dropFolder ?? (fileCfg.issues?.dropFolder !== false),
    },
    ...(compute ? { compute } : {}),
    configFile: { exists: read.exists, version: read.version, problems },
  };
}

/** Which vault folders are essentials and which hold a project's notes (shared/vault-areas.ts), checked; a problem is
 * said once at start and never falls back to a wider default. */
function vaultAreasFromFile(raw: unknown): Pick<AppConfig, 'vaultLayout' | 'vaultLayoutProblems'> {
  const { layout, problems } = resolveVaultAreas(raw);
  for (const p of problems) console.warn(`[config] ${p}`);
  return { vaultLayout: layout, ...(problems.length ? { vaultLayoutProblems: problems } : {}) };
}

function normalizePositiveInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value;
  if (typeof value === 'string' && /^\d{1,9}$/.test(value.trim())) {
    const num = Number(value.trim());
    if (Number.isInteger(num) && num > 0) return num;
  }
  return undefined;
}

function normalizePositiveNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string' && /^\d{1,9}(\.\d{1,6})?$/.test(value.trim())) {
    const num = Number(value.trim());
    if (Number.isFinite(num) && num > 0) return num;
  }
  return undefined;
}

function normalizeOptionalText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function normalizeOptionalTextList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const cleaned = value
    .map((item) => normalizeOptionalText(item))
    .filter((item): item is string => item !== undefined);
  return cleaned.length > 0 ? Array.from(new Set(cleaned)) : undefined;
}

function resolveComputeConfig(over: AppConfig['compute'], file: ConfigFile['compute']): ComputeConfig | undefined {
  const rawDocker = over?.docker ?? file?.docker;
  const rawGcp = over?.gcp ?? file?.gcp;
  if (!rawDocker && !rawGcp) return undefined;

  const dockerAllowedImages = normalizeOptionalTextList(rawDocker?.allowedImages);
  const docker: ComputeDockerConfig | undefined = rawDocker
    ? {
        ...(rawDocker.enabled !== undefined ? { enabled: rawDocker.enabled === true } : {}),
        ...(normalizeOptionalText(rawDocker.binaryPath) ? { binaryPath: normalizeOptionalText(rawDocker.binaryPath) } : {}),
        ...(normalizeOptionalText(rawDocker.localDaemonEndpoint) ? { localDaemonEndpoint: normalizeOptionalText(rawDocker.localDaemonEndpoint) } : {}),
        ...(normalizeOptionalText(rawDocker.dockerContext) ? { dockerContext: normalizeOptionalText(rawDocker.dockerContext) } : {}),
        ...(normalizeOptionalText(rawDocker.defaultImageDigest) ? { defaultImageDigest: normalizeOptionalText(rawDocker.defaultImageDigest) } : {}),
        ...(dockerAllowedImages ? { allowedImages: dockerAllowedImages } : {}),
        ...(rawDocker.cpuLimit !== undefined ? { cpuLimit: rawDocker.cpuLimit } : {}),
        ...(rawDocker.memoryLimit !== undefined ? { memoryLimit: rawDocker.memoryLimit } : {}),
        ...(normalizePositiveInt(rawDocker.maxTtlSeconds) !== undefined ? { maxTtlSeconds: normalizePositiveInt(rawDocker.maxTtlSeconds) } : {}),
      }
    : undefined;

  const rawChannel = rawGcp?.workloadChannel;
  const workloadChannel: ComputeGcpWorkloadChannelConfig | undefined = rawChannel
    ? {
        ...(normalizePositiveInt(rawChannel.loopbackPort) !== undefined ? { loopbackPort: normalizePositiveInt(rawChannel.loopbackPort) } : {}),
        ...(normalizeOptionalText(rawChannel.bearerTokenEnv) ? { bearerTokenEnv: normalizeOptionalText(rawChannel.bearerTokenEnv) } : {}),
      }
    : undefined;

  const gcpAllowedMachineTypes = normalizeOptionalTextList(rawGcp?.allowedMachineTypes);
  const gcpMaxValidationBudgetUsd = normalizePositiveNumber(rawGcp?.maxValidationBudgetUsd);
  const gcp: ComputeGcpConfig | undefined = rawGcp
    ? {
        ...(rawGcp.enabled !== undefined ? { enabled: rawGcp.enabled === true } : {}),
        ...(normalizeOptionalText(rawGcp.projectId) ? { projectId: normalizeOptionalText(rawGcp.projectId) } : {}),
        ...(normalizeOptionalText(rawGcp.zone) ? { zone: normalizeOptionalText(rawGcp.zone) } : {}),
        ...(normalizeOptionalText(rawGcp.defaultMachineType) ? { defaultMachineType: normalizeOptionalText(rawGcp.defaultMachineType) } : {}),
        ...(gcpAllowedMachineTypes ? { allowedMachineTypes: gcpAllowedMachineTypes } : {}),
        ...(normalizeOptionalText(rawGcp.accessTokenEnv) ? { accessTokenEnv: normalizeOptionalText(rawGcp.accessTokenEnv) } : {}),
        acknowledgeNoGcpHardDollarCap: rawGcp.acknowledgeNoGcpHardDollarCap === true,
        ...(gcpMaxValidationBudgetUsd !== undefined ? { maxValidationBudgetUsd: gcpMaxValidationBudgetUsd } : {}),
        ...(workloadChannel && Object.keys(workloadChannel).length > 0 ? { workloadChannel } : {}),
        ...(normalizePositiveInt(rawGcp.maxTtlSeconds) !== undefined ? { maxTtlSeconds: normalizePositiveInt(rawGcp.maxTtlSeconds) } : {}),
      }
    : undefined;

  return {
    ...(docker ? { docker } : {}),
    ...(gcp ? { gcp } : {}),
  };
}
