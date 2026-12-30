import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { DEFAULT_STRATA_URL, findRepoRoot, type AppConfig } from './config.js';
import { Store } from './store.js';
import { VaultService } from './vault.js';
import { MemoryService } from './memory.js';
import { ProviderRegistry } from './providers/index.js';
import { resolveBinary } from './providers/common.js';
import { followCutOverSqliteAuthority } from './native-hosts/follow-sqlite-authority.js';
import { AgentService } from './agents/service.js';
import { ManagedSessions } from './agents/managed/service.js';
import { claudeRoute, claudeSubscriptionProfile, selectClaudeBinary, selectedClaudeChooserRoute, toClaudeBinarySpec } from './agents/managed/claude-preflight.js';
import { realCliDefaultSources } from './agents/managed/cli-defaults.js';
import { defaultHermesBinary } from './agents/managed/hermes-binary.js';
import { RuntimeNotStarted } from './agents/managed/contract.js';
import { DesktopBridge } from './agents/managed/desktop-bridge.js';
import { AgentRegistryShadowCoordinator } from './agents/managed/registry-shadow.js';
import type { LegacyTeamParticipantHint } from './db/shadow-import.js';
import { setStarterPreference } from './agents/managed/runtime-starter.js';
import { runtimeJobs } from './agents/managed/runtime-job.js';
import { inspectWindowsProcess } from './agents/managed/windows-process.js';
import { DEFAULT_NATIVE_HOST_FLAGS, isTestProviderV3Enabled, NATIVE_PROCESS_HOST_SWITCH, NATIVE_WORKTREE_POOL_SWITCH, readNativeHostFlags, type NativeHostFlags } from './native-hosts/flags.js';
import { NativeHostsManager, type NativeHostsManagerOptions } from './native-hosts/manager.js';
import { RustWin32BrokerClient } from './process/host.js';
import type { SessionBackgroundShellHandoff, SessionOpenSpec } from './providers/v3/contract.js';
import type { OpenCodeKeptSiblingsHandoff } from './providers/v3/drivers/acp-driver.js';
import { filetimeTicksToUnixNs, normalizeWin32Path, unixNsToFiletimeTicks } from './providers/v3/drivers/provider-broker.js';
import type { CustodyRecord, OwnedProcessIdentity } from '../shared/unified.js';
import { SPAWN_STARTER_DEFAULT } from '../shared/types.js';
import { ProjectService } from './projects/service.js';
import { GraphStore } from './graph/graph-store.js';
import { OrchestrationService } from './orchestration/service.js';
import { RoomService } from './orchestration/rooms.js';
import { TeamEngineExclusionGuard } from './orchestration/engine-guard.js';
import { CanvasService } from './canvas/service.js';
import { ActivityService } from './activity/service.js';
import { AgentNavigation } from './workspaces/agent-navigation.js';
import { APP_ACTION_TYPE } from '../shared/components-app-action.js';
import { appActionPort } from './workspaces/review-actions.js';
import { workspaceAgentTool } from './workspaces/agent-tools.js';
import { WorkspaceStore } from './workspaces/store.js';
import { DraftStore } from './drafts/store.js';
import { NotesStore } from './notes/store.js';
import { ThemeStore } from './themes/store.js';
import type { NewsService } from './home/news.js';
import { ModuleRegistry, SERVER_MODULES } from './modules/index.js';
import { moduleOffText } from '../shared/modules.js';
import { FileService } from './files/service.js';
import { TerminalManager } from './terminal/manager.js';
import { SystemService } from './system/service.js';
import { loadedIdentity } from './system/build-records.js';
import { ensureKnownProjects } from './seed.js';
import { registerRoutes } from './routes.js';
import { resolveUnderRoot } from './lib/paths.js';
import { sourceCheckoutRoot } from './lib/source-checkout.js';
import { rootPlaces } from './projects/roots.js';
import { userPaths } from './lib/user-paths.js';
import { holdsPageKey, newStartId, pageKey, pageSession } from './lib/page-key.js';
import { MCP_CLIENT_HEADER, MCP_TOOL_HEADER, gatewayOnly, gatewayReadPath } from './platform/mcp-inbox.js';
import { WorktreeService } from './orchestration/worktrees.js';
import { WorktreePoolCoordinator } from './orchestration/worktree-pool-coordinator.js';
import { NetworkGrants } from './agents/managed/network-grants.js';
import { hostTools, networkRequestTool, type HostTool } from './agents/managed/host-tools.js';
import { askQuestionTool } from './agents/managed/components.js';
import { TurnToolRegistry, askQuestionBesideOnly } from './agents/managed/turn-tools.js';
import { namedOwnerHttpServers, mcpSources } from './agents/managed/mcp-servers.js';
import { usableVaultTools, vaultToolsFor } from './vault/agent-tools.js';
import { guideTurnTools } from './guide/tools.js';
import { guideService } from './guide/service.js';
import { vaultProposeFor } from './vault/propose-tool.js';
import { DirectVaultWrites } from './vault/direct-writes.js';
import { RemoteAccess, deviceActor, deviceCookie, deviceToken } from './remote/devices.js';
import { doorCompression } from './remote/compress.js';
import { TOUCH_FILE, TOUCH_LOCAL_ONLY, isTouchPath } from './remote/touch.js';
import { NotificationCenter, connectNotifications } from './notifications/center.js';
import { WatcherService } from './orchestration/watchers.js';
import { WATCHER_WEBHOOK_PATH, WATCH_SOURCE_INFO } from '../shared/watchers.js';
import { SeenMarks } from './notifications/seen.js';
import { UsageHistory, observeUsage } from './platform/usage-history.js';
import { TokenUsage } from './platform/usage-tokens.js';
import { projectLookup, usageParticipants } from './platform/usage-evidence.js';
import { SessionTokens } from './platform/usage-sessions.js';
import { ownerLabel, setOwnerName } from './lib/owner.js';
import { TrustService } from './trust/service.js';
import { contextPackRefs } from './agents/managed/context-pack.js';
import { DEFAULT_VAULT_LAYOUT } from '../shared/vault-areas.js';
import { CONNECTION_LEVEL_LABEL, TRUST_IDS, describeGrant } from '../shared/trust.js';
import { signInAnswersFile, StoredSignInUsage } from './platform/signin/scheduler.js';
import { agyVersionReader } from './platform/signin/tool-version.js';
import { runtimeVersions } from './agents/managed/runtime-versions.js';
import { claudeCliUsage } from './platform/claude-cli-usage.js';
import { realSignInStores } from './platform/signin/stores.js';
import { appVersion } from './lib/changelog.js';
import { setCrewNames } from '../shared/identity.js';
import { VoiceService, type VoiceOptions } from './voice/service.js';
import { AttachmentStore } from './attachments/store.js';
import { PauseControl } from './pause/control.js';
import { CheckoutService } from './system/checkouts.js';
import { observedSessions, pauseSources } from './pause/sources.js';
import { leaseHold, mayHoldLeases } from './pause/lease-hold.js';
import { HealthService } from './health/service.js';
import { ConnectionsRegistry } from './connections/registry.js';
import { SkillsService, skillPlaces, skillId } from './connections/skills.js';
import { LaunchProfiles } from './local/profiles.js';
import { withLiveEndpoints } from './local/endpoints.js';
import { Machines } from './machines/service.js';
import type { SharedCompute } from './compute/shared.js';
import { makeSharedCompute } from './compute/attach.js';
import { CapabilityReader } from './local/capabilities.js';
import { ModelLibrary } from './local/models.js';
import { HubAuth } from './local/hf-auth.js';
import { LocalEngines } from './local/engines.js';
import { localCatalog, localDetector, localHardware, localServers, oneClickDeps } from './local/routes.js';
import { OneClick } from './local/oneclick.js';
import { cardTags, knownCardLabels } from './local/card-tags.js';
import { LocalMedia } from './local-media/service.js';
import type { CardCheck } from '../shared/local-cards.js';
import { AssistantsService } from './connections/assistants.js';
import { FeedsService } from './connections/feeds.js';
import { contextSources, healthChecks, hermeticMachine, realMachine, type HealthMachine } from './health/checks.js';
import { agentDefaultsOf, effectiveNetwork, mcpLevels, MCP_EVERY } from '../shared/access.js';
import { PAUSE_LEVEL_LABEL } from '../shared/pause.js';
import type { ManagedAction, ManagedConfig, ManagedSession } from '../shared/unified.js';
import { exhaustedReading } from '../shared/limits.js';
import { IssueService } from './issues/service.js';
import { CollabService } from './collab/service.js';
import { sharedRunToolsFor } from './collab/agents/attach.js';
import { teamsPort } from './issues/teams-port.js';
import type { IssuesWiring } from './issues/wiring.js';
import type { IssuesDropFolder } from './issues/drop-folder.js';
import { issueToolsFor } from './issues/agent-tools.js';
import { mediaToolsFor } from './local-media/agent-tools.js';
import { studioCards } from './local-media/component.js';
import { STUDIO_RESULT_TYPE } from '../shared/components-studio.js';
import { MODEL_TYPES } from '../shared/components-model.js';
import { modelCards } from './local/component.js';
import type { ComponentActionPort } from './agents/managed/component-actions.js';
import { localModelToolsFor } from './local/agent-tools.js';
import { connectIssueNotices } from './issues/notices.js';

/** Which listener a request came in on, set by that listener's own app for each request and never read from a header. */
export interface Listener {
  /** True for the remote door (2026-10-22): Tailscale Serve to the second listener on 127.0.0.1. */
  door: boolean;
  /** The origins its pages have: the loopback ones on the local listener, only https://<pinned host> through the door. */
  origins: string[];
  /** Through the door, once paired: the device the request came from. */
  device?: { id: string; name: string };
  /** Through the door: what Tailscale Serve reported for it, as the door's checks accepted it. */
  tailscale?: { host: string; login: string; from?: string };
}
declare module 'hono' {
  interface ContextVariableMap {
    listener: Listener;
  }
}

export interface AppContext {
  config: AppConfig;
  store: Store;
  vault: VaultService;
  memory: MemoryService;
  providers: ProviderRegistry;
  agents: AgentService;
  projects: ProjectService;
  graphs: GraphStore;
  orchestration: OrchestrationService;
  /** The Canvas (upgrade plan 5.2: absent while its module is off, canvas/module.ts). */
  canvas?: CanvasService;
  /** Live Activity (upgrade plan 5.2: absent while its module is off, activity/module.ts). */
  activity?: ActivityService;
  /** The spatial workspace (2026-10-08): arrangements, drafts, app notes and checklists, scoped files, terminals. */
  workspaces: WorkspaceStore;
  agentNavigation: AgentNavigation;
  drafts: DraftStore;
  notes: NotesStore;
  /** Theme Studio (2026-11-20): the owner's themes, their kept revisions and which theme each scope shows (themes/store.ts). */
  themes: ThemeStore;
  files: FileService;
  terminals: TerminalManager;
  system: SystemService;
  /** Shared rooms and Team Workspaces: transcripts, tasks and runs over managed conversations (no runtime of its own). */
  rooms: RoomService;
  /** The Watcher (2026-11-23, orchestration/watchers.ts): each team's watched events told to the teammates they concern, as
   * the owner's own message. Its look and its folder watches run only in the real service; started by start.ts. */
  watchers?: WatcherService;
  /** Network grants and requests for agents whose network is "Ask when needed" (2026-10-11). */
  grants: NetworkGrants;
  /** Editing teammates' own git worktrees: snapshots, change scans, integration (docs/TEAM-WORKSPACE.md). */
  worktrees?: WorktreeService;
  /** The remote door (2026-10-22): its switch, the pinned Tailscale address and login, paired devices and pairing requests. */
  remote?: RemoteAccess;
  /** Windows notifications and task reminders (2026-10-27): decided here, shown by the desktop app. Its timer runs only in
   * the real service (start.ts); tests check on request. Absent while the Notifications module is off (upgrade plan 5.2). */
  notifications?: NotificationCenter;
  /** Done until seen (2026-11-06, notifications/seen.ts): which sessions' ended turns the owner has seen. The core's since
   * upgrade plan 5.2, so the conversation list keeps its marks while the Notifications module is off. */
  seen: SeenMarks;
  /** Voice (2026-10-29; on the ChatGPT subscription since 2026-11-02, docs/voice/README.md): GPT-Live calls, off until set up. */
  voice?: VoiceService;
  /** What a page holds on the local listener (lib/page-key.ts), and the code in the link a browser tab starts from (new on every
   * start). `start` is this start's id (not secret) and `session` the page's credential for it (pageSession), which the
   * desktop window and a browser tab hold in place of the key. */
  page: { key: string; entry: string; start: string; session: string };
  /** Attachments (2026-11-07): files attached to a managed or room conversation, outside every project (attachments/store.ts). */
  attachments: AttachmentStore;
  /** AI news for Home (2026-11-07, home/news.ts): the feeds in data/config.json, read on a schedule only in the real
   * service and only while enabled. Absent while the AI news module is switched off (home/news-module.ts). */
  news?: NewsService;
  /** The optional modules (upgrade plan 1.10, 2026-11-10; modules/registry.ts): which are on, what each starts and the
   * routes each owns. A module that is off starts nothing, its services above are absent and its routes say so. */
  modules: ModuleRegistry;
  /** Pause everything (upgrade plan 1.2, 2026-11-10; pause/control.ts): the one state every dispatch point reads before
   * it starts or hands out anything, and the one answer to "is this running". Its level survives a restart. */
  pause: PauseControl;
  /** Housekeeping (upgrade plan 1.6, 2026-11-10; system/checkouts.ts): every project's checkouts with who is in each,
   * the two-writers warning, and the removal of a worktree that holds nothing. It reads; it removes only when asked. */
  checkouts: CheckoutService;
  /** Health in one place (upgrade plan 1.7, 2026-11-10; health/service.ts): the checks and the one list they make. Its
   * slow timer runs only in the real service (start.ts); tests run a check on request. */
  health: HealthService;
  /** The usage reading history (upgrade plan 3.5, platform/usage-history.ts): the readings the usage row already gets,
   * kept 60 days, with each window's pace and the notices at 80% and 95%. Absent in a context made by hand. */
  usageHistory?: UsageHistory;
  /** Token activity (2026-11-19, platform/usage-tokens.ts): each finished managed turn's tokens by runtime and day, kept
   * 90 days in data/usage/tokens.json. Absent in a context made by hand. */
  tokenUsage?: TokenUsage;
  /** Claude Code's and Codex's tokens read from their own session files (2026-11-20, platform/usage-sessions.ts), in the
   * background in the real service; tokenUsage's report takes those two runtimes' days from it. */
  tokenSessions?: SessionTokens;
  /** Connections (upgrade plan 4b.1, 2026-11-10; connections/registry.ts): what is attached (skills, assistants, data
   * sources), what each may see and do, whether it is on and for whom. Its `for` is the one decision other code asks. */
  connections: ConnectionsRegistry;
  /** Skills (upgrade plan 4b.2; connections/skills.ts): the skills Claude Code and Codex have, a look before installing,
   * install and remove. Only the real service reads the real tool folders; any other one gets stand-ins in its data folder. */
  skills: SkillsService;
  /** Assistants (upgrade plan 4b.3; connections/assistants.ts): the gateway's clients as it publishes them, and add, rotate
   * and revoke through its own issue function. Any service but the real one gets the stand-in machine's folders. */
  assistants?: AssistantsService;
  /** Feeds (upgrade plan 4b.4; connections/feeds.ts): the AI news reader's sources, added, turned off and removed through
   * the config writer with its backup. */
  feeds: FeedsService;
  /** The trust model (upgrade plan 1.0, 2026-11-10; trust/service.ts, docs/TRUST-MODEL.md): who may see which part of the
   * vault, the grants the owner gave, and the record of vault reads and writes. The gate in front of every vault tool. */
  trust: TrustService;
  /** Live usage through each tool's own sign-in (upgrade plan, 2026-11-10; platform/signin/): every provider off until
   * The owner turns it on in Settings. Its timer runs only in the real service (start.ts); tests tick it themselves. */
  signInUsage?: StoredSignInUsage;
  /** Launch profiles for local model servers (upgrade plan 4.4, 2026-11-10; local/profiles.ts): start and stop a model
   * server with chosen settings, only one this service started, and the endpoints its healthy servers become. */
  localProfiles?: LaunchProfiles;
  /** Other computers whose model servers this PC uses over SSH (2026-12-22, server/machines). */
  machines?: Machines;
  /** Computers used between people in a shared project (2026-12-22, server/compute/shared.ts). */
  sharedCompute?: SharedCompute;
  /** Optional user-supplied Hugging Face token for gated/private models (Stage 2, 2026-11-24; local/hf-auth.ts). Absent
   * while the Local models module is off. Never exposed to agents, voice or shared projects. */
  localHubAuth?: HubAuth;
  /** The model manager (upgrade plan 4.3, 2026-11-10; local/models.ts): the model files in the folders the owner named,
   * their headers' facts, disk use, and one download at a time that only the owner's page starts. */
  localModels?: ModelLibrary;
  /** Engines, native (cockpit plan C4, 2026-11-22; local/engines.ts): llama.cpp builds installed from the publisher's
   * releases into the owner's folder, only at his page's click, sharing the model manager's one transfer at a time. */
  localEngines?: LocalEngines;
  /** The one-click setup (2026-11-22; local/oneclick.ts): one press runs the tabs' own calls in order on the plan the app
   * chooses (folders, engine, model, launch profile, start, endpoint), one run at a time, kept in data/local-oneclick. */
  localOneClick?: OneClick;
  /** Image and video, the engine half (cockpit plan M1, 2026-11-22; local-media/service.ts): ComfyUI found in the owner's
   * folders, its launch profiles, Start and Stop of only what it started, its health and the memory guard. Absent while the
   * module is off. */
  localMedia?: LocalMedia;
  /** One card tag across ComfyUI profiles, launch profiles and configured endpoints (cockpit plan M1, local/card-tags.ts):
   * who else holds a card now, asked before each start. Absent in a context made by hand. */
  cards?: CardCheck;
  /** The tool bridge (2026-11-10; agents/managed/turn-tools.ts): each managed session's secret and running turn, shared by
   * the managed sessions, which set the turn, and the bridge's routes, which answer it. Memory only. */
  turnTools: TurnToolRegistry;
  /** Direct writes to the vault by Trusted agents, reviewed after the fact (the owner, 2026-11-10; vault/direct-writes.ts). */
  directWrites: DirectVaultWrites;
  /** Issues and Releases (2026-11-19; issues/service.ts): the one writer of issues, builds, releases, receipts and
   * observations. Absent while its module is off. */
  issues?: IssueService;
  /** The release-record wiring (A3, issues/wiring.ts): the controller's records into the issues service, and the service's
   * own observation. Made by the issues module's start; absent while the module is off. */
  issuesWiring?: IssuesWiring;
  /** The issues drop folder (2026-11-20, issues/drop-folder.ts): new issues other sessions on this PC leave in a per-user
   * folder, filed through the issue import. Made by the issues module's start; absent while the module is off. */
  issuesDropFolder?: IssuesDropFolder;
  /** Shared projects (2026-11-22, collab/service.ts): the engine's supervisor, and later the adapters to the domain
   * services. Absent while the collaboration module is off (no engine process is made); the engine is started only by the
   * module's start in the real service. */
  collab?: CollabService;
  /** Opt-in WP-2 native hosts coordinator (behind LATTICE_NATIVE_HOSTS, OFF by default; server/native-hosts/manager.ts). */
  nativeHosts?: NativeHostsManager;
  /** WP-1 persistent agent shadow import, identity drift comparator, and OFF-by-default registry read adapter. */
  agentRegistryShadow?: AgentRegistryShadowCoordinator;
  /** Opt-in WP-5 WorktreeService <-> WorktreePrepPool coordinator (gated behind LATTICE_NATIVE_WORKTREE_POOL_USE, OFF in v1 & v2). */
  worktreePoolCoordinator?: WorktreePoolCoordinator;
  /** Optional local-only desktop hook armed before an installer or update restart so `before-quit` uses `restartDetach()`. */
  onPrepareRestartDetach?: () => void;
}

/**
 * seedReal registers the known projects, the vault's project notes and the vault map (off in tests);
 * discoverVault can turn the vault discovery on or off on its own. Live Activity reads transcripts in the background
 * only in the real service (activityBackground, default seedReal); tests read on request.
 */
export function createContext(config: AppConfig, opts: { seedReal?: boolean; discoverVault?: boolean; activityBackground?: boolean; voice?: VoiceOptions; health?: Partial<HealthMachine>; nativeHostFlags?: Partial<NativeHostFlags>; newReleaseFolder?: boolean; nativeHostsOptions?: Omit<NativeHostsManagerOptions, 'dataDir' | 'flags' | 'live'>; agentRegistryRead?: boolean; worktreePoolUse?: boolean; onPrepareRestartDetach?: () => void } = {}): AppContext {
  const store = new Store(config.dataDir);
  // the optional modules (upgrade plans 1.10 and 5.2): which are on comes from the configuration; one made by hand has them
  // all. Made first: every service a module owns is made through it (make), and is absent while the module is off.
  const modules = new ModuleRegistry(config.modules, SERVER_MODULES, config.moduleReasons);
  // the one vault service (upgrade plans 2.0 and 2.1): every caller reads through it, its layout says where projects,
  // decisions and the timeline are, and its writes keep each note's previous version in the app's own history store
  const vault = new VaultService(config.vaultPath, { historyDir: config.paths?.vaultHistory ?? userPaths({ appRoot: config.appRoot, set: { data: config.dataDir } }).vaultHistory, history: config.vault?.history, layout: config.vault?.layout });
  const memory = new MemoryService(store, config, vault);
  const providers = new ProviderRegistry(config);
  const agents = new AgentService({ config, store, providers });
  setOwnerName(config.ownerName);
  setCrewNames(config.remoteAgents);
  const graphs = new GraphStore(config.dataDir);
  const real = opts.seedReal ?? true;
  // Pause everything (upgrade plan 1.2): made before any service that starts or sends, each of which is handed it as its
  // gate. A pause that was on when the service closed is on again from this line, before anything can be dispatched.
  // Only the real service on its own data folder also holds the PC's heavy jobs (pause/lease-hold.ts).
  const lateHealth: { service?: HealthService; watchers?: WatcherService } = {};
  const pause = new PauseControl(config.dataDir, {
    timers: real,
    ...(real && mayHoldLeases(config) ? { leases: leaseHold(config.appRoot) } : {}),
    observed: () => observedSessions(agents),
    onChange: (change) => {
      // the health list says a pause at once, not at its next look (its own timer is minutes apart)
      lateHealth.watchers?.outside?.reconcile();
      void lateHealth.service?.run('pause').catch(() => undefined);
      store.appendEvent({ type: 'pause.level', entityType: 'preference', entityId: 'pause', actor: { kind: 'user', name: change.by }, summary: `Pause everything: ${PAUSE_LEVEL_LABEL[change.from]} to ${PAUSE_LEVEL_LABEL[change.to]}, by ${change.by}. At that moment ${change.counts.running + change.counts.draining + change.counts.cancelling} in flight and ${change.counts.held} held.${change.note ? ` ${change.note}` : ''}`.slice(0, 1500), payload: { from: change.from, to: change.to, counts: change.counts } });
    },
  });
  providers.runner.pause = pause;
  providers.runner.updating = (provider) => agents.managed?.programUpdating(provider);
  // Live Activity: observation of what sessions do with files and commands; it starts and sends nothing
  // its own module since 5.2: off, no transcript is watched for it and the services below take no activity reader
  const activity = modules.make('activity', () => new ActivityService({ config, store, agents, graphs, providers }, { background: opts.activityBackground ?? real }));
  // a summary set to Local waits while the Local models module is off (5.2)
  const localOff = () => (modules.on('local-models') ? undefined : moduleOffText('local-models'));
  const projects = new ProjectService({ config, store, vault, providers, agents, graphs, activity, pause, localOff }, { discoverVault: opts.discoverVault ?? real });
  // Opt-in WP-2 native hosts behind LATTICE_NATIVE_HOSTS (OFF by default); today's runtime remains default & fallback.
  // S7.2: Only read process.env in a real boot (`real === true`); non-live test contexts ignore stray shell env
  // unless `opts.nativeHostFlags` is explicitly supplied or BOTH `LATTICE_NATIVE_PROVIDER_V3=on` and
  // `LATTICE_TEST_ALLOW_PROVIDER_V3=on` are explicitly opted in for switch-ON Vitest verification.
  const testProviderV3 = !real && isTestProviderV3Enabled();
  const envForFlags: NodeJS.ProcessEnv = opts.nativeHostFlags?.processHost === false || opts.nativeHostFlags?.worktreePool === false
    ? {
        ...process.env,
        ...(opts.nativeHostFlags?.processHost === false ? { [NATIVE_PROCESS_HOST_SWITCH]: 'off' } : {}),
        ...(opts.nativeHostFlags?.worktreePool === false ? { [NATIVE_WORKTREE_POOL_SWITCH]: 'off' } : {}),
      }
    : process.env;
  const askedFlags: NativeHostFlags = {
    ...(real ? readNativeHostFlags(envForFlags) : { ...DEFAULT_NATIVE_HOST_FLAGS, ...(testProviderV3 ? { providerV3: true } : {}) }),
    ...(opts.nativeHostFlags ?? {}),
  };
  // A folder already cut over to SQLite keeps its Agents and Rooms authority when nobody chose otherwise (2026-12-10): with
  // the switches unset the operations store opened read-only and New agent offered no runtime; Teams and shared
  // conversations would have stayed read-only had only Agents been followed.
  const resolvedFlags: NativeHostFlags = real || opts.nativeHostFlags
    ? followCutOverSqliteAuthority(askedFlags, config.dataDir, real ? envForFlags : {}, { agentsSqlite: opts.nativeHostFlags?.agentsSqlite !== undefined, roomsSqlite: opts.nativeHostFlags?.roomsSqlite !== undefined }).flags
    : askedFlags;
  const nativeHostsRef: { manager?: NativeHostsManager } = {};
  // the outbox: on start, anything being sent becomes delivery-unknown and anything confirmed but unsent is held
  const orchestration = new OrchestrationService(
    { config, store, agents, providers, pause },
    {
      enabled: config.orchestration.enabled,
      agentsSqliteEnabled: resolvedFlags.agentsSqlite,
      sqliteDb: () => (nativeHostsRef.manager?.persistence?.isOpen ? nativeHostsRef.manager.persistence.db : undefined),
    },
  );
  // the Canvas: its layout file, and a read model over the services above (it starts and sends nothing itself)
  const canvas = modules.make('canvas', () => new CanvasService({ config, store, agents, orchestration, activity }));
  if (real) ensureKnownProjects(store, config);
  projects.discover(true);
  // Registered project roots become readable roots (scoped filesystem access).
  for (const p of store.state.projects) if (p.rootPath && fs.existsSync(p.rootPath) && !config.roots.includes(p.rootPath)) config.roots.push(p.rootPath);
  // the spatial workspace: presentation, recoverable drafts and app-owned notes live apart from workspace.json
  const workspaces = new WorkspaceStore(config.dataDir);
  const drafts = new DraftStore(config.dataDir);
  orchestration.drafts = drafts;
  const notes = new NotesStore(config.dataDir);
  const themes = new ThemeStore(config.dataDir);
  const files = new FileService({ config, store, vault, previews: () => modules.on('previews') });
  const worktrees = new WorktreeService({
    root: config.teams.worktreeRoot,
    sourceCheckout: () => sourceCheckoutRoot(config.appRoot),
    privatePaths: () => rootPlaces(config).stores,
  });
  // Network grants (2026-10-11) and Agentic OS's own tools for a turn: the network request for an agent that asks, and
  // the Orchestrator's actions for a team's Orchestrator (decided by the team service; rooms are created just below).
  const grants = new NetworkGrants(config.dataDir);
  const connections = new ConnectionsRegistry(config.dataDir);
  const late: { sharedRun?: (s: ManagedSession) => HostTool[] | undefined; rooms?: RoomService; guide?: (s: ManagedSession) => HostTool[] | undefined; guideConfigure?: (s: ManagedSession, next: ManagedConfig) => string | undefined; issueTools?: (s: ManagedSession, a: ManagedAction) => HostTool[]; localTools?: (s: ManagedSession, a: ManagedAction) => HostTool[]; componentActions?: (type: string) => ComponentActionPort | undefined; nativeHosts?: NativeHostsManager } = {};
  const skills = new SkillsService({ places: real ? skillPlaces() : { claudeHome: path.join(config.dataDir, 'stand-in-tools', 'claude'), codexHome: path.join(config.dataDir, 'stand-in-tools', 'codex') }, registry: connections, dataDir: config.dataDir, projects: () => store.state.projects, processHost: () => late.nativeHosts?.processHost });
  const turnTools = (s: ManagedSession, a: ManagedAction, attachmentReader?: HostTool) => {
    // Shared projects (package 5B, collab/agents/tools.ts): a conversation made for a shared run gets its run's typed
    // project actions and its owner's vault reading tools, and nothing else of the app's (none once its run is over)
    const shared = late.sharedRun?.(s);
    if (shared) return shared.length ? hostTools(shared) : undefined;
    // the setup guide (addition B, server/guide): its two tools and nothing else of the app's, or none where its runtime
    // cannot take them
    const guide = late.guide?.(s);
    if (guide) return guide.length ? hostTools(guide) : undefined;
    const tools: HostTool[] = [];
    if (attachmentReader) tools.push(attachmentReader);
    if (s.provider === 'codex' && effectiveNetwork(s.config) === 'ask') tools.push(networkRequestTool(grants, s, a.scope ?? {}));
    tools.push(...(late.rooms?.teams.orchestratorTools(s, a) ?? []));
    // a team member's way to read its team's brief and protocol whole (lean deliveries, 2026-11-13: later deliveries
    // carry only what changed in them)
    tools.push(...(late.rooms?.teams.memberTools(s, a) ?? []));
    // Orchestration v2 Swarm Lead tools (BB-1): returns [] when orchestrationV2 is OFF or session is not an active Lead.
    tools.push(...(late.nativeHosts?.swarmLeadTools(s, a) ?? []));
    // a swarm agent's review reach (2026-12-09): verdicts and findings, for every bound agent of a running run
    tools.push(...(late.nativeHosts?.swarmReviewTools(s, a) ?? []));
    // the vault tools (upgrade plan 2.3): search, read and list, each call decided by the trust model and recorded; and the
    // one way an agent asks for a change to a note (2.4): a proposal in the owner's review queue, never a write. Since
    // 2026-11-13 (lean deliveries) only the ones this agent can use (usableVaultTools): a Trusted agent keeps all four
    const usable = usableVaultTools(trust, s);
    tools.push(...vaultToolsFor({ vault, trust, files, enabled: config.vault?.tools !== false }, s).filter((t) => usable.has(t.name)));
    if (usable.has('vault_propose')) tools.push(...vaultProposeFor({ vault, trust, files, memory, store, enabled: config.vault?.tools !== false }, s, { actionId: a.id }));
    // Issues and Releases (package D, issues/agent-tools.ts): issues_read and issues_write while the module runs, for an
    // agent that can see a project; two definitions and no issue content, last so the earlier tools keep their place
    tools.push(...(late.issueTools?.(s, a) ?? []));
    // Image and video, and Local models (2026-11-23; shared/local-agent-tools.ts): each while its module runs, the reading
    // ones to every agent here, the ones that change this PC or reach Hugging Face by the agent's permissions and network
    tools.push(...(late.localTools?.(s, a) ?? []));
    const outsideWake = !!late.rooms?.teams.outsideWoken(a);
    if (!outsideWake) tools.push(workspaceAgentTool(ctx, s, a.id));
    // show_question (2026-11-25, docs/COMPONENTS.md): a question with options shown in this conversation, its answer coming
    // back later as the person's own message. Every role and level (asking changes nothing on the PC); last, so every
    // tool before it keeps its place. A shared run and the setup guide returned above and do not get it. Every ordinary turn
    // gets it, also one with none of the app's other tools (the owner lifted the rule on 2026-11-25), where it alone starts
    // a tool bridge or Claude's in-process tool server. AGENTIC_OS_ASK_QUESTION=beside (turn-tools.ts askQuestionBesideOnly,
    // read at each turn) hands it only beside another of the app's tools, as before: an A/B of its cost on one build, and a
    // way back
    // Not on a turn woken by a Watcher outside source (2026-11-26, Orion's choice under the brief's safe default, for the owner’s
    // review; docs/DECISIONS.md): its reply stays in the room, and a question or a plan review raised from it would be a new
    // path out of the room
    if (agents.managed && !outsideWake && (tools.length || !askQuestionBesideOnly())) tools.push(askQuestionTool(agents.managed, s, a));
    return tools.length ? hostTools(tools) : undefined;
  };
  // The trust model (upgrade plan 1.0, docs/TRUST-MODEL.md): who may see which part of the vault, the grants the owner
  // gave and the record of vault reads and writes, all in the app's own state. Made before the managed sessions, whose
  // context packets are its first caller. A grant's subject is checked against what exists; every change of a grant is
  // also an event in the app's history.
  const trust = new TrustService({
    dataDir: config.dataDir,
    layout: config.vaultLayout ?? DEFAULT_VAULT_LAYOUT,
    ...(config.vaultLayoutProblems ? { layoutProblems: config.vaultLayoutProblems } : {}),
    projects: () => store.state.projects,
    teamOf: (sessionId) => {
      const teams = late.rooms?.teams, member = teams?.members().find((m) => m.sessionId === sessionId && !m.archived);
      if (!teams || !member) return undefined;
      const team = teams.team(member.teamId), lead = team.orchestrator?.participantId;
      return { id: team.id, role: lead && team.participants.some((p) => p.id === lead && p.sessionId === sessionId && !p.removedAt) ? 'orchestrator' : 'teammate' };
    },
    exists: {
      agent: (id) => { try { return !!agents.managed?.get(id); } catch { return false; } },
      project: (id) => store.state.projects.some((p) => p.id === id),
      team: (id) => { try { return !!late.rooms?.teams.team(id); } catch { return false; } },
    },
    onChange: ({ kind, grant, by }) => store.appendEvent({ type: `trust.grant.${kind}`, entityType: 'preference', entityId: `trust:${grant.id}`, actor: { kind: 'user', name: by.kind === 'device' ? deviceActor({ name: by.name ?? 'a paired device' }).name : ownerLabel() }, summary: `Vault grant ${kind}: ${describeGrant(grant)}`.slice(0, 1500), payload: { grantId: grant.id, level: grant.subject.level, revision: grant.revision } }),
    // the owner's standing choice for his agents' proposed changes (2026-11-10): each turn on or off is in the history
    onWriteback: ({ from, to, by }) => store.appendEvent({ type: `trust.writeback.${to}`, entityType: 'preference', entityId: 'trust:writeback', actor: { kind: 'user', name: by.kind === 'device' ? deviceActor({ name: by.name ?? 'a paired device' }).name : ownerLabel() }, summary: to === 'apply' ? 'Your agents\' proposed changes to your notes are applied at once, each keeping the version it replaced, with an undo.' : 'Your agents\' proposed changes to your notes wait for your approval again.', payload: { from, to } }),
    // what each agent may use (4b.5): a skill is on for an agent whose permissions switch Your skills on, as Connections has
    // it for a Claude skill of yours (a project's skills load in that project; Codex loads every skill of its own)
    skillOn: (s, id, teamId) => {
      if (!(s.config?.grants ?? []).includes('skills')) return false;
      const [, runtime, level, project] = id.split(':');
      if (runtime !== s.provider) return false;
      if (runtime === 'claude' && level === 'user') return connections.for({ agentId: s.id, ...(s.projectId ? { projectId: s.projectId } : {}), ...(teamId ? { teamId } : {}) }, [id]).includes(id);
      if (runtime === 'claude' && level === 'project') return !!s.projectId && project === s.projectId;
      return runtime === 'codex' && (level === 'user' || level === 'built-in');
    },
    // the owner's changes of an assistant's level or of an MCP server's tools marked as reading, each in the history
    onConnection: (change) => store.appendEvent({ type: `trust.connection.${change.kind}`, entityType: 'preference', entityId: `trust:${change.kind === 'assistant' ? `assistant:${change.id}` : change.id}`, actor: { kind: 'user', name: change.by.kind === 'device' ? deviceActor({ name: change.by.name ?? 'a paired device' }).name : ownerLabel() }, summary: (change.kind === 'assistant' ? `${change.id}: ${CONNECTION_LEVEL_LABEL[change.from]} → ${CONNECTION_LEVEL_LABEL[change.to]}${change.to === 'act' ? ', as its key allows' : ''}.` : `${change.id}: tools marked as reading ${change.to.length ? change.to.join(', ') : 'none'}.`).slice(0, 1500), payload: change.kind === 'assistant' ? { clientId: change.id, from: change.from, to: change.to } : { id: change.id, from: change.from, to: change.to } }),
  });
  // Connections (4b.2): a managed Claude agent with the skills permission is handed only your skills that are on for it
  // (connections.for); a skill with no record there is on for everyone, as Claude Code itself has it. What a turn is handed
  // is recorded by the trust model before it is handed (4b.5); when that cannot be recorded, nothing is handed.
  const userSkills = (s: ManagedSession, a: ManagedAction) => (names: string[]) => {
    // decided by the trust model for this agent and the team this turn works for (skillOn above reads the registry); a
    // hand-over the record cannot hold refuses the turn as not started, before the runtime starts, exactly as the MCP
    // hand-over does in the service (review of 4b.5: the adapter calls this inside start(), where any other error left the
    // turn unknown with its custody held)
    const handed = names.filter((name) => trust.connectionFor(s, { id: skillId('claude', 'user', name), of: 'skill' }, { teamId: a.scope?.teamId ?? null }).level !== 'off');
    try { trust.recordHandOver({ id: s.id, runtime: s.provider }, a.id, 'skill', handed.map((name) => ({ id: skillId('claude', 'user', name), level: 'act' as const, basis: 'own-permissions' as const }))); }
    catch (error) { throw new RuntimeNotStarted(`${(error as Error).message} Nothing was started.`, 'UNAVAILABLE'); }
    return handed;
  };
  // the memory queue applies an agent's proposal at once only while the owner's standing choice says so
  memory.standing = () => trust.writeback.mode();
  // Direct writes by Trusted agents (the owner, 2026-11-10; vault/direct-writes.ts): the shadow before such a turn, the look
  // after it, each change kept as a version and listed in Memory review with an undo. Whether an agent may is the trust
  // model's (TrustService.writesVaultDirectly), asked at each turn.
  const directWrites = new DirectVaultWrites({ vault, memory, trust, store });
  // Attachments (2026-11-07): a managed send that failed or was cancelled before it reached its runtime gives its
  // attachments back to the composer; a room message keeps its own.
  const attachments = new AttachmentStore({ dataDir: config.dataDir, root: config.attachments?.root });
  attachments.released = (kind, _id, sentIn) => {
    if (kind !== 'managed' || typeof sentIn !== 'string') return false;
    const action = orchestration.store.state.managed.actions.find(a => a.id === sentIn) ?? orchestration.store.managedHistory.actionById(sentIn);
    return !!action && (action.delivery === 'failed' || action.delivery === 'cancelled');
  };
  // Launch profiles (upgrade plan 4.4): a server one of them started, once it answers, is an endpoint Local agents can use
  // both are the Local models module's (5.2): absent while it is off
  // cockpit plan C2: a llama.cpp build's own --help says which server settings it takes (no version pins)
  // cockpit plan C4 (its review): a build Agentic OS installed is checked against its recorded SHA-256 before anything runs
  // it: a Start, and the profile form's --help and --list-devices reads. One check (LocalEngines.programProblem), used by all three
  const programCheck = (exe: string) => ctx.localEngines?.programProblem(exe) ?? Promise.resolve(undefined);
  // cockpit plan M1: a profile with a card label asks, before it starts, whether another server holds that card (ctx.cards)
  const localProfiles = modules.make('local-models', () => new LaunchProfiles({ dataDir: config.dataDir, moreLive: () => [...(machines?.endpoints() ?? []), ...(ctxHolder.current?.sharedCompute?.endpoints() ?? [])], pause, capabilities: new CapabilityReader({ pause, programCheck }), programCheck, cardCheck: (card, asker) => ctx.cards?.(card, asker) ?? Promise.resolve(undefined), processHost: () => late.nativeHosts?.processHost, compute: () => (late.nativeHosts?.flags.compute ? late.nativeHosts.computeConsumers?.createLocalAiCockpitConsumer() : undefined) }));
  const machines: Machines | undefined = modules.make('local-models', () => new Machines({ dataDir: config.dataDir, home: config.paths?.home ?? os.homedir(), pause, changed: () => { localProfiles?.syncLiveEndpointsFile(); ctxHolder.current?.localMedia?.away.sync(); } }));
  const liveLocal = () => [...(localProfiles?.endpoints() ?? []), ...(machines?.endpoints() ?? []), ...(ctxHolder.current?.sharedCompute?.endpoints() ?? [])];
  const ctxHolder: { current?: AppContext } = {};
  // optional Hugging Face token (Stage 2, 2026-11-24): stored in SecretStore, used only when a gated/private repo needs it
  const localHubAuth = modules.make('local-models', () => new HubAuth({ dataDir: config.dataDir }));
  // the model manager (upgrade plan 4.3): no folder until the owner adds one; a download stops while paused
  const localModels = modules.make('local-models', () => new ModelLibrary({ dataDir: config.dataDir, pause, profiles: () => localProfiles?.report().profiles ?? [], ...(localHubAuth ? { hubAuth: localHubAuth } : {}) }));
  // the tool bridge (turn-tools.ts): Grok, Local · Hermes and Gemini in Standard Local reach the same tools through it
  const turnToolRegistry = new TurnToolRegistry();
  // MCP servers (2026-10-13): only the real service reads the runtimes' own configurations in the home folder; every other
  // context, tests included, reads stand-ins under its data folder (upgrade plan 4b.5: Connections lists them), as skills do.
  // The real service is handed its own files too (mcp-reach, 2026-11-13: the same ones it read by default), since a service
  // looks at local MCP servers before a turn only with files of its own; Grok's and Cursor's are read for that look alone.
  const standInMcp = real ? mcpSources() : { claude: path.join(config.dataDir, 'stand-in-tools', 'claude', '.claude.json'), codex: path.join(config.dataDir, 'stand-in-tools', 'codex', 'config.toml'), antigravity: path.join(config.dataDir, 'stand-in-tools', 'gemini', 'mcp_config.json'), grok: path.join(config.dataDir, 'stand-in-tools', 'grok', 'config.toml'), cursor: path.join(config.dataDir, 'stand-in-tools', 'cursor', 'mcp.json') };
  // the owner's own CLI defaults (2026-11-13, cli-defaults.ts): only the real service reads his CLIs' settings files; every
  // other one reads stand-ins under its data folder, as MCP servers and skills do
  const cliDefaults = real ? realCliDefaultSources(path.dirname(agents.agentDirs.codexSessions)) : { claude: path.join(config.dataDir, 'stand-in-tools', 'claude', 'settings.json'), codex: path.join(config.dataDir, 'stand-in-tools', 'codex', 'config.toml'), grok: path.join(config.dataDir, 'stand-in-tools', 'grok', 'config.toml'), antigravity: path.join(config.dataDir, 'stand-in-tools', 'gemini', 'settings.json') };
  // token activity (2026-11-19, platform/usage-tokens.ts): each finished managed turn counted once into a daily roll-up;
  // Claude Code and Codex from their own session files (2026-11-20, usage-sessions.ts), every session on the PC, read a
  // budgeted pass at a time in the background (the real service only; nothing while paused)
  const tokenSessions = new SessionTokens({
    dataDir: config.dataDir, dirs: () => agents.agentDirs, paused: () => pause.holding(), background: real,
    projects: () => projectLookup({ projects: store.state.projects, participants: usageParticipants(late.rooms?.teams) }),
  });
  const tokenUsage = new TokenUsage(config.dataDir, { sessions: tokenSessions });
  tokenSessions.start();
  const resolveServiceClaudeConfig = () => {
    const p = config.providers;
    const route = selectedClaudeChooserRoute(claudeRoute(p.claudeManagedAuth, p.claudeManagedRoute), p.claudeManagedRouteChoice);
    const profile = p.claudeProfile ?? (route?.credential === 'subscription-oauth' ? claudeSubscriptionProfile() : undefined);
    const selected = selectClaudeBinary({
      configuredBinary: p.claudeBinary,
      hasExplicitProfile: Boolean(p.claudeProfile),
      dataDir: config.dataDir,
      resolveExplicit: () => providers.resolveNonBlocking('claude'),
      resolveInstalled: () => providers.resolveNonBlocking('claude'),
      substitute: false,
    });
    return {
      ...(selected.chosen ? { installedBinary: toClaudeBinarySpec(selected.chosen, selected.configured) } : {}),
      ...(route ? { route } : {}),
      ...(profile ? { profile } : {}),
    };
  };
  const resolveServiceClaudeConfigAsync = async () => {
    const p = config.providers;
    const route = selectedClaudeChooserRoute(claudeRoute(p.claudeManagedAuth, p.claudeManagedRoute), p.claudeManagedRouteChoice);
    const profile = p.claudeProfile ?? (route?.credential === 'subscription-oauth' ? claudeSubscriptionProfile() : undefined);
    const resolved = await providers.resolveAsync('claude');
    const selected = selectClaudeBinary({
      configuredBinary: p.claudeBinary,
      hasExplicitProfile: Boolean(p.claudeProfile),
      dataDir: config.dataDir,
      resolveExplicit: () => resolved,
      resolveInstalled: () => resolved,
      substitute: false,
    });
    return {
      ...(selected.chosen ? { installedBinary: toClaudeBinarySpec(selected.chosen, selected.configured) } : {}),
      ...(route ? { route } : {}),
      ...(profile ? { profile } : {}),
    };
  };
  const resolveServiceCodexConfig = () => {
    const bin = providers.resolveNonBlocking('codex');
    const route = config.providers.codexManagedRoute;
    return { ...(bin ? { binary: bin } : {}), ...(route ? { route } : {}) };
  };
  const resolveServiceCodexConfigAsync = async () => {
    const bin = await providers.resolveAsync('codex');
    const route = config.providers.codexManagedRoute;
    return { ...(bin ? { binary: bin } : {}), ...(route ? { route } : {}) };
  };
  const v3DriverDefaults = resolvedFlags.providerV3
    ? {
        claude: {
          ...resolveServiceClaudeConfig(),
          resolveConfig: resolveServiceClaudeConfig,
          resolveConfigAsync: resolveServiceClaudeConfigAsync,
          transcriptRestoreProvider: (spec: SessionOpenSpec) => agents.managed?.resolveClaudeTranscriptRestore(spec),
          onBackgroundShellHandoff: (handoff: SessionBackgroundShellHandoff) =>
            agents.managed?.handleV3BackgroundShellHandoff(handoff).then(() => undefined),
        },
        codex: {
          ...resolveServiceCodexConfig(),
          resolveConfig: resolveServiceCodexConfig,
          resolveConfigAsync: resolveServiceCodexConfigAsync,
        },
        // These drivers already resolve at the point of use. Constructing the service
        // must not synchronously search PATH for three CLIs on every desktop launch.
        antigravity: { resolveBin: () => providers.resolve('antigravity') },
        antigravityPerTurn: { resolveBin: () => providers.resolveAsync('antigravity') },
        grok: { resolveBin: () => providers.resolve('grok') },
        opencode: {
          resolveBin: () => providers.resolve('opencode'),
          openCode: {
            localRoute: (spec: SessionOpenSpec) => (spec.config ? agents.managed?.openCodeLocalRouteForV3(spec.config) : undefined),
            onKeptSiblings: (handoff: OpenCodeKeptSiblingsHandoff) =>
              agents.managed?.handleV3OpenCodeKeptSiblings(handoff).then(() => undefined),
          },
        },
        localStrata: {
          url: config.local?.strataUrl ?? DEFAULT_STRATA_URL,
          keyEnv: config.local?.keyEnv ?? 'STRATA_API_KEY',
          resolveEndpoints: () => {
            const fallbackUrl = config.local?.strataUrl ?? DEFAULT_STRATA_URL;
            const live = ctxHolder.current, liveProfiles = [...((live?.localProfiles ?? localProfiles)?.endpoints() ?? []), ...((live?.machines ?? machines)?.endpoints() ?? []), ...(live?.sharedCompute?.endpoints() ?? [])];
            return {
              endpoints: withLiveEndpoints(config.local?.endpoints, fallbackUrl, liveProfiles),
              fallbackUrl,
              defaultKeyEnv: config.local?.keyEnv ?? 'STRATA_API_KEY',
            };
          },
          resolveEndpoint: () => ({
            url: config.local?.strataUrl ?? DEFAULT_STRATA_URL,
            keyEnv: config.local?.keyEnv ?? 'STRATA_API_KEY',
          }),
          dataDir: config.dataDir,
        },
        localHermes: {
          // Fail closed (2026-12-10): the configured Hermes, or with none configured the default install the app's runtime
          // detection uses; when neither resolves the driver refuses rather than starting a bare `hermes` from PATH.
          ...(() => {
            const resolved = resolveBinary(config.providers.hermesBinary || defaultHermesBinary());
            return resolved ? { bin: resolved } : {};
          })(),
          resolveBin: () => resolveBinary(config.providers.hermesBinary || defaultHermesBinary()),
        },
      }
    : undefined;
  const mergedV3DriverDefaults = v3DriverDefaults
    ? {
        ...v3DriverDefaults,
        ...opts.nativeHostsOptions?.defaultV3DriversOptions,
        claude: (() => {
          const override = opts.nativeHostsOptions?.defaultV3DriversOptions?.claude;
          const { resolveConfigAsync: baseResolveAsync, ...baseWithoutAsync } = v3DriverDefaults.claude;
          const merged = {
            ...(override?.resolveConfig && !override.resolveConfigAsync ? baseWithoutAsync : v3DriverDefaults.claude),
            ...override,
          };
          if (
            override
            && !override.resolveConfig
            && !override.resolveConfigAsync
            && (override.installedBinary !== undefined || override.bundledBinary !== undefined || override.route !== undefined || override.profile !== undefined)
          ) {
            const baseResolve = v3DriverDefaults.claude.resolveConfig;
            merged.resolveConfig = () => {
              const live = baseResolve();
              return {
                installedBinary: override.installedBinary !== undefined ? override.installedBinary : live.installedBinary,
                ...(override.bundledBinary !== undefined ? { bundledBinary: override.bundledBinary } : {}),
                route: override.route !== undefined ? override.route : live.route,
                profile: override.profile !== undefined ? override.profile : live.profile,
              };
            };
            merged.resolveConfigAsync = async () => {
              const live = await baseResolveAsync();
              return {
                installedBinary: override.installedBinary !== undefined ? override.installedBinary : live.installedBinary,
                ...(override.bundledBinary !== undefined ? { bundledBinary: override.bundledBinary } : {}),
                route: override.route !== undefined ? override.route : live.route,
                profile: override.profile !== undefined ? override.profile : live.profile,
              };
            };
          }
          return merged;
        })(),
        codex: (() => {
          const override = opts.nativeHostsOptions?.defaultV3DriversOptions?.codex;
          const { resolveConfigAsync: baseResolveAsync, ...baseWithoutAsync } = v3DriverDefaults.codex;
          const merged = {
            ...(override?.resolveConfig && !override.resolveConfigAsync ? baseWithoutAsync : v3DriverDefaults.codex),
            ...override,
          };
          if (
            override
            && !override.resolveConfig
            && !override.resolveConfigAsync
            && (override.binary !== undefined || override.route !== undefined)
          ) {
            const baseResolve = v3DriverDefaults.codex.resolveConfig;
            merged.resolveConfig = () => {
              const live = baseResolve();
              return {
                binary: override.binary !== undefined ? override.binary : live.binary,
                route: override.route !== undefined ? override.route : live.route,
              };
            };
            merged.resolveConfigAsync = async () => {
              const live = await baseResolveAsync();
              return {
                binary: override.binary !== undefined ? override.binary : live.binary,
                route: override.route !== undefined ? override.route : live.route,
              };
            };
          }
          return merged;
        })(),
        opencode: {
          ...v3DriverDefaults.opencode,
          ...opts.nativeHostsOptions?.defaultV3DriversOptions?.opencode,
          openCode: {
            ...v3DriverDefaults.opencode.openCode,
            ...opts.nativeHostsOptions?.defaultV3DriversOptions?.opencode?.openCode,
          },
        },
        localStrata: (() => {
          const override = opts.nativeHostsOptions?.defaultV3DriversOptions?.localStrata;
          if (!override) return v3DriverDefaults.localStrata;
          const { resolveEndpoints: _baseResolveEndpoints, ...baseWithoutResolveEndpoints } = v3DriverDefaults.localStrata;
          const overridesRoute = override.endpoints !== undefined || override.resolveEndpoint !== undefined || override.url !== undefined;
          return {
            ...(overridesRoute && !override.resolveEndpoints ? baseWithoutResolveEndpoints : v3DriverDefaults.localStrata),
            ...override,
          };
        })(),
      }
    : opts.nativeHostsOptions?.defaultV3DriversOptions;
  const loadedBuild = loadedIdentity();
  const nativeHosts = new NativeHostsManager({
    dataDir: config.dataDir,
    ...(config.vaultPath ? { vaultPath: config.vaultPath } : {}),
    live: real,
    flags: resolvedFlags,
    ownerApprovalToken: () => orchestration.approvalToken,
    worktrees,
    resolveRepositoryRoot: (key) => store.state.projects.find((p) => p.id === key)?.rootPath,
    ...(!real && !opts.nativeHostsOptions?.installChannel ? { installChannel: 'v1' as const } : {}),
    ...(loadedBuild.known && loadedBuild.buildId ? { buildId: loadedBuild.buildId } : {}),
    ...(config.vaultPath ? { vaultPaths: [config.vaultPath] } : {}),
    ...(config.compute ? { computeConfig: config.compute } : {}),
    ...opts.nativeHostsOptions,
    ...(mergedV3DriverDefaults ? { defaultV3DriversOptions: mergedV3DriverDefaults } : {}),
  });
  late.nativeHosts = nativeHosts;
  nativeHostsRef.manager = nativeHosts;
  nativeHosts.bindAgentsAuthorityReader(() => orchestration.store.getAuthoritySummary());
  const explicitPoolUse = opts.worktreePoolUse ?? opts.nativeHostFlags?.worktreePoolUse;
  const worktreePoolCoordinator = new WorktreePoolCoordinator({
    worktrees,
    getPool: () => nativeHosts.worktreePool,
    getRevisionReviews: () => nativeHosts.revisionReviews,
    getProjects: () => store.state.projects,
    isUseEnabled: () => explicitPoolUse ?? nativeHosts.flags.worktreePoolUse,
  });
  worktreePoolCoordinator.attach();
  nativeHosts.bindWorktreePoolStatusReader(() => worktreePoolCoordinator.getRuntimeStatus());
  const registryReadEnabled = opts.agentRegistryRead ?? opts.nativeHostFlags?.agentRegistryRead ?? nativeHosts.flags.agentRegistryRead;
  const agentRegistryShadow = new AgentRegistryShadowCoordinator({
    dataDir: config.dataDir,
    getPersistence: () => nativeHosts.shadowDb,
    getSessions: () => agents.managed?.all() ?? [],
    getTeamHints: () => {
      const hints = new Map<string, LegacyTeamParticipantHint>();
      const teams = late.rooms?.shadowSnapshot().teams ?? [];
      for (const team of teams) {
        for (const p of team.participants ?? []) {
          if (!p.sessionId || !p.id) continue;
          hints.set(p.sessionId, {
            participantId: p.id,
            teamId: team.id,
            ...(typeof p.handle === 'string' ? { handle: p.handle } : {}),
            ...(typeof p.role === 'string' ? { role: p.role } : {}),
            ...(typeof p.color === 'number' ? { color: p.color } : {}),
          });
        }
      }
      return hints;
    },
    registryReadEnabled,
  });
  // Mechanism-aware process inspector for RuntimeCustody (Activation 1 Scenario 12):
  // - Records owned by `rust-broker` reconcile via the Rust Win32 broker (even if restarted with switch OFF, lazily and shut down afterward).
  // - Records owned by `runtime-jobs` (or absent, legacy/switch-OFF) reconcile via `inspectWindowsProcess` (even if restarted with switch ON).
  const inspectCustodyProcess = async (
    pid: number,
    expected?: OwnedProcessIdentity,
    end = false,
    backend?: CustodyRecord['custodyBackend'],
  ) => {
    if (backend === 'rust-broker' && process.platform === 'win32') {
      const existing = nativeHosts.getProviderBrokerClient();
      const scoped = existing
        ? undefined
        : new RustWin32BrokerClient({ unrefChild: true, ...opts.nativeHostsOptions?.processHostOptions?.rustBroker });
      const client = existing ?? scoped!;
      try {
        const verifiedExpected = expected
          ? { pid: expected.pid, createdAtNs: filetimeTicksToUnixNs(expected.createdAt), executablePath: normalizeWin32Path(expected.executable) }
          : undefined;
        const obs = await client.inspectPid(pid, verifiedExpected, end);
        return {
          state: obs.state,
          ...(obs.identity
            ? { identity: { pid: obs.identity.pid, createdAt: unixNsToFiletimeTicks(obs.identity.createdAtNs), executable: obs.identity.executablePath } }
            : {}),
          ...(obs.detail ? { detail: obs.detail } : {}),
        };
      } catch (err) {
        return {
          state: 'inaccessible' as const,
          detail: `Rust Win32 broker unavailable to reconcile rust-broker custody record: ${err instanceof Error ? err.message : String(err)}`,
        };
      } finally {
        if (scoped) await scoped.shutdown().catch(() => undefined);
      }
    }
    return inspectWindowsProcess(pid, expected, end);
  };
  agents.managed = new ManagedSessions({ config, store, providers, operations: orchestration.store, files, notes, worktrees, grants, attachments, pause, trust, directWrites, tokens: tokenUsage, hostTools: turnTools, turnTools: { registry: turnToolRegistry }, userSkills, usageReading: (provider) => exhaustedReading(orchestration.providerUsage().providers, provider), ...(standInMcp ? { mcpSources: standInMcp } : {}), cliDefaults, liveLocalEndpoints: liveLocal, openCodeServers: async fresh => modules.on('local-models') ? localServers(ctx).allWithProfiles(fresh) : [], observedLocalContext: (endpoint, model) => modules.on('local-models') ? localServers(ctx).observedContext(endpoint, model) : undefined, runtimeOff: (provider) => (provider === 'local' ? localOff() : undefined), configureProblem: (s, next) => late.guideConfigure?.(s, next), pack: (s) => (config.vault?.contextPack === false ? [] : contextPackRefs(vault, s.projectId ? store.state.projects.find((p) => p.id === s.projectId)?.name : undefined)), bridge: new DesktopBridge({ dirs: agents.agentDirs, dataDir: config.dataDir }), ...(real || process.env.AGENTIC_OS_CLAUDE_PROJECTS ? { claudeProjectsDir: agents.agentDirs.claudeProjects } : {}), historyVersion: (provider, id) => agents.managedHistoryVersion(provider, id), checkWriter: (cwd, nativeId, provider, writes, signal, own) => agents.checkManagedWriter(cwd, nativeId, provider, writes, signal, own), warmStart: () => store.state.preferences.warmStart !== false, componentActions: (type) => late.componentActions?.(type), custodyInspectProcess: inspectCustodyProcess, agentRegistryShadow: agentRegistryShadow.managedHook(), ...(nativeHosts.flags.providerBroker ? { inspectProcess: inspectCustodyProcess, isRustBrokerPid: (id) => nativeHosts.isProviderBrokerPid(id), providerBrokerJobs: () => nativeHosts.providerBrokerJobs } : {}), ...(nativeHosts.flags.providerV3 ? { providerV3: () => nativeHosts.providerV3, providerV3Enabled: true, providerV3Error: () => nativeHosts.providerV3InitError, onAcknowledgeCorruptLedger: (note) => nativeHosts.acknowledgeCorruptLedger(note) } : { providerV3Enabled: false }) });
  agents.projectManagedRead = (session) => agentRegistryShadow.projectSession(session);
  nativeHosts.bindAgentRegistryDriftSummary(() => agentRegistryShadow.getDriftSummary());
  if (nativeHosts.flags.providerV3) nativeHosts.bindProviderV3RoutingSummary(() => agents.managed!.providerV3RoutingSummary());
  // Start agents in the background (Settings › Advanced; spawn package, 2026-11-13): asked at every runtime start, so a change
  // takes effect at the next one; the owner's choice as stored (routes.ts), or the default for one who has not chosen, and
  // AGENTIC_OS_SPAWN_STARTER=off still wins
  setStarterPreference(() => store.state.preferences.spawnStarter ?? SPAWN_STARTER_DEFAULT);
  orchestration.start(); // Ownership and exact unsent cancellation evidence are restored before outbox reconciliation.
  // Rooms recover after managed custody: unadmitted deliveries become held, admitted ones follow their exact action.
  // Team Workspaces live in the same store: a running Team Run pauses on restart and nothing is resent.
  const teamEngineGuard = new TeamEngineExclusionGuard();
  const rooms = new RoomService({
    dataDir: config.dataDir, managed: agents.managed!, drafts, files, notes, worktrees, grants, attachments, pause,
    projects: () => store.state.projects,
    storageBackend: resolvedFlags.roomsSqlite ? 'sqlite' : 'json',
    initializeEmptySqlite: opts.newReleaseFolder,
    sqliteDb: () => (nativeHosts.persistence?.isOpen ? nativeHosts.persistence.db : undefined),
    compareEnabled: resolvedFlags.roomsCompare,
    engineGuard: teamEngineGuard,
  });
  late.rooms = rooms;
  rooms.start();
  nativeHosts.bindRoomsAuthorityReader(() => ({
    ...rooms.getAuthoritySummary(),
    ...(opts.newReleaseFolder && rooms.readOnlyReason ? { initializationFailure: rooms.readOnlyReason } : {}),
  }));
  nativeHosts.bindRoomsCompareSummary(() => rooms.getCompareSummary());
  // unsent attachments older than a week go on start (bounded); a failure here never stops the service
  try { attachments.sweep(); } catch (error) { console.warn(`[attachments] the start sweep did not finish: ${(error as Error).message}`); }
  if (nativeHosts.flags.shadowDb) {
    rooms.setShadowHook(nativeHosts.createRoomShadowHook());
    nativeHosts.bindRoomsDriftSummary(() => nativeHosts.persistence?.getRoomsDriftSummary());
  }
  const terminals = new TerminalManager({
    dataDir: config.dataDir,
    files,
    ...(nativeHosts.flags.processHost ? { jobs: nativeHosts.createTerminalJobsBridge(runtimeJobs) } : {}),
    ...(nativeHosts.flags.terminalHost ? { terminalHost: () => nativeHosts.terminalHost } : {}),
    ...(nativeHosts.flags.terminalHost && (real || opts.nativeHostsOptions?.terminalHostOptions?.persistAcrossRestart)
      ? { expectHostReattach: true }
      : {}),
  });
  if (nativeHosts.flags.terminalHost) nativeHosts.bindTerminalRoutingSummary(() => terminals.hostRoutingSummary());
  const system = new SystemService(config.dataDir);
  // the Remote door module's (5.2): off, remote.json is not read and the door never opens (start.ts)
  const remote = modules.make('remote', () => new RemoteAccess({ dataDir: config.dataDir, store, port: config.remotePort }));
  // Housekeeping (upgrade plan 1.6): the checkouts of every project, read from git through the evidence worker and from
  // the lists above; the one change it makes is removing a worktree the owner named, recorded in the project's history
  const checkouts = new CheckoutService({
    projects: () => store.state.projects,
    agents: async () => (await agents.list()).agents,
    known: () => agents.knownAgents(),
    teams: () => rooms.teams.worktrees(),
    poolEntries: () => {
      if (!nativeHosts.persistence?.isOpen) {
        if (nativeHosts.flags.worktreePool) throw new Error('The app can’t check which working copies it has reserved. Try again when it’s ready.');
        return [];
      }
      return nativeHosts.persistence.db.rawDb.prepare(
        "SELECT id, worktree_path AS worktreePath, branch, pool_state AS poolState, owner_session_id AS ownerSessionId FROM worktree_pool_entries WHERE pool_state != 'archived'",
      ).all() as Array<{ id: string; worktreePath: string; branch: string; poolState: string; ownerSessionId: string | null }>;
    },
    retireClaim: (claim) => {
      if (!nativeHosts.persistence?.isOpen) return;
      nativeHosts.persistence.db.rawDb.prepare(`UPDATE worktree_pool_entries
        SET pool_state = 'archived', owner_agent_id = NULL, owner_session_id = NULL, updated_at = ?
        WHERE id = ? AND worktree_path = ? AND branch = ? AND owner_session_id = ? AND pool_state IN ('claimed', 'dirty')`)
        .run(new Date().toISOString(), claim.id, claim.path, claim.branch, claim.ownerSessionId);
    },
    teamFolders: (top, common) => worktrees.repoFolders(top, common),
    dataDir: config.dataDir,
    record: ({ projectId, by, removal }) => store.appendEvent({ type: 'checkout.removed', entityType: 'project', entityId: projectId, projectId, actor: { kind: 'user', name: by }, summary: `${removal.leftover ? 'Leftover folder' : 'Worktree'} removed: ${removal.removed}${removal.branch ? ` (its branch ${removal.branch} is kept)` : ''}${removal.links.length ? `; ${removal.links.join(', ')} removed as a link, its target untouched` : ''}`.slice(0, 1500), payload: { ...removal } }),
  });
  // the usage reading history (upgrade plan 3.5): fed the readings the usage row already gets, no new source
  const usageHistory = new UsageHistory(config.dataDir);
  // live usage through each tool's own sign-in: its readings join the providers' row, so the history, pace and alerts
  // read them like any other source; each provider is asked only while its switch is on and nothing is paused
  // A service that is not the real one (tests, fixtures) never looks at this PC's home folder or its stores, nor asks a
  // provider, even with a switch on: its home is an empty folder of its own, its environment is empty (no APPDATA), its
  // fetch refuses, and it is handed no reader of a SQLite row or a Windows credential, so Cursor's database and
  // Antigravity's entry in Credential Manager are never opened. Only the real one is handed the real readers (stores.ts).
  const standIn = real
    ? { stores: realSignInStores() }
    : { home: path.join(config.dataDir, 'stand-in-home'), env: {}, fetch: (async () => { throw new Error('a service that is not the real one asks no provider'); }) as unknown as typeof fetch };
  // Claude's figure is asked of the installed Claude CLI first (the owner, 2026-11-19; claude-cli-usage.ts): the
  // CLI uses and renews its own sign-in, with no message and no model turn, and the sign-in is read only when it gives no
  // reading. Only the real service is handed it, so a test or a stand-in never starts a real CLI.
  const asks = real ? { asks: { claude: claudeCliUsage(providers, () => agents.managed) } } : {};
  // Antigravity's reading names agy's client mark with the version agy itself last reported here (core.ts, clientMark;
  // 2026-11-24): the newest release recorded on a turn this app ran (runtime-versions.ts), else what the installed agy
  // says to `--version` (signin/tool-version.ts; the real service only), never a fixed one. What each answer held is kept
  // as structure in the data folder (scheduler.ts).
  const agyRelease = agyVersionReader({ recorded: () => runtimeVersions(config.dataDir).list('antigravity')[0]?.version, ...(real ? { installed: () => providers.refreshBinaryAsync('antigravity') } : {}) });
  const toolVersion = (id: string, stop?: AbortSignal) => (id === 'antigravity' ? agyRelease(stop) : undefined);
  const signInUsage = new StoredSignInUsage({ allowed: (id) => config.usage?.storedSignIn[id] === true, paused: () => pause.holding(), version: appVersion(config.appRoot), toolVersion, answersFile: signInAnswersFile(config.dataDir), ...standIn, ...asks });
  orchestration.storedSignIn = () => signInUsage.readings();
  // which ended turns the owner has seen: the core's (5.2), shared with the notification center while it is on
  const seen = new SeenMarks(config.dataDir);
  // Windows notifications read what the services above already hold; they answer, send and start nothing. The
  // Notifications module's (5.2): off, there is no center and its timer never starts (start.ts)
  const notifications: NotificationCenter | undefined = modules.make('notifications', () => new NotificationCenter(config.dataDir, {
    attention: () => orchestration.attention(),
    networkRequests: () => grants.pending(),
    orchestratorRequests: () => rooms.teams.needs(),
    pairings: () => remote?.status().pairings ?? [],
    lists: () => notes.listLists(),
    sharedCheckouts: () => checkouts.notices(),
    usage: () => observeUsage(usageHistory, orchestration.providerUsage().providers, notifications),
  }, { seen }));
  connectNotifications(notifications, agents.managed!, rooms, seen);
  const keyValue = pageKey(config.dataDir), startId = newStartId();
  const page = { key: keyValue, entry: randomBytes(18).toString('base64url'), start: startId, session: pageSession(keyValue, startId) };
  // Health in one place (upgrade plan 1.7): each check asks a service above for the fact it already holds, and a gateway
  // key's due warning goes to the notification center, which says each one once. Only the real service looks at the PC
  // around it (the gateway's port, the home folder); any other one gets a machine of its own, so nothing real is probed.
  const machine: HealthMachine = { ...(real ? realMachine() : hermeticMachine(config.dataDir)), ...opts.health };
  // AI news is a module (upgrade plan 1.10): its service exists only while the module is on and is made after this
  // context, so the news check asks for it late, and reads "off" while there is none
  const lateNews: { service?: Pick<NewsService, 'status'> } = {};
  const newsNow: Pick<NewsService, 'status'> = { status: () => lateNews.service?.status() ?? { items: [], feeds: [], enabled: false, refreshMinutes: 0, refreshing: false } };
  // the MCP gateway module's (5.2): no assistants are listed or issued while it is off. Each assistant's level (4b.5) is
  // the trust model's; its row shows it
  const assistants = modules.make('mcp-gateway', () => new AssistantsService({ places: machine.places, statusFile: machine.gatewayStatusFile, registry: connections, level: (id) => { const d = trust.assistantLevel(id); return { level: d.level, basis: d.basis }; } }));
  // the live usage readings' report as the context holds it when a check runs (a test may put a stand-in there)
  const lateSignIn: { service?: Pick<StoredSignInUsage, 'report'> } = {};
  const signInNow: Pick<StoredSignInUsage, 'report'> = { report: () => (lateSignIn.service ?? signInUsage).report() };
  // Issues and Releases (2026-11-19): the module's own service, absent while it is off (nothing of data/issues/ is touched)
  const issues = modules.make('issues', () => new IssueService({ dataDir: config.dataDir, attachmentsRoot: attachments.root, projects: () => store.state.projects, teams: teamsPort(() => rooms.teams), attachments }));
  // Shared projects (2026-11-22): the engine's supervisor, made only while the module is on; making it reads and starts
  // nothing (the module's start does, in the real service only)
  const collab = modules.make('collaboration', () => new CollabService({ dataDir: config.dataDir }));
  const ctx = { config, store, vault, memory, providers, agents, projects, graphs, orchestration, canvas, activity, workspaces, agentNavigation: new AgentNavigation(), drafts, notes, themes, files, terminals, system, rooms, worktrees, grants, remote, notifications, seen, page, attachments, pause, modules, checkouts, usageHistory, tokenUsage, tokenSessions, connections, skills, assistants, trust, signInUsage, localProfiles, machines, localHubAuth, localModels, turnTools: turnToolRegistry, directWrites, issues, collab, nativeHosts, agentRegistryShadow, worktreePoolCoordinator } as AppContext;
  ctxHolder.current = ctx;
  nativeHosts.bindLiveOrchestrationDeps({
    getManaged: () => agents.managed,
    getIssues: () => ctx.issues,
    getProjects: () => store.state.projects,
    getPause: () => pause,
    engineGuard: teamEngineGuard,
    resolveTeamIdForSession: (sessionId) => rooms.teams.members().find((m) => m.sessionId === sessionId && !m.archived)?.teamId,
    // a swarm's new agents start where any new agent of the owner's starts (Settings, "Your agents"; 2026-12-09)
    getAgentDefaults: () => agentDefaultsOf(store.state.preferences.agentDefaults),
  });
  // engines, native (cockpit plan C4): the Local models module's, absent while it is off. Every service it reads is asked
  // through ctx at the moment it needs it, so a replaced one (a test's) is the one used
  ctx.localEngines = modules.make('local-models', () => new LocalEngines({ dataDir: config.dataDir, pause, repoRoot: findRepoRoot(), library: () => ctx.localModels, catalog: () => localCatalog(ctx).report(localHardware(ctx).latest()), detection: () => localDetector(ctx).latest(), profiles: () => ctx.localProfiles?.report().profiles ?? [] }));
  // the one-click setup (2026-11-22): its plan and its steps read every service through ctx when they run (oneClickDeps)
  ctx.localOneClick = modules.make('local-models', () => new OneClick({ dataDir: config.dataDir, pause, deps: () => oneClickDeps(ctx) }));
  // Image and video (cockpit plan M1): ComfyUI's launch profiles, absent while its module is off; one card tag across it,
  // the launch profiles and the configured endpoints, each source asked through ctx when a start asks
  ctx.cards = cardTags(ctx);
  // finding ComfyUI and installing a fresh copy (2026-11-23): the per-user home the one-press setup uses, the model
  // manager's download (asked through ctx when the install runs) and the hardware reading (kept a minute). A service that
  // is not the real one (tests) looks through no folder and lists no process: its scan has no roots
  ctx.localMedia = modules.make('local-media', () => new LocalMedia({ dataDir: config.dataDir, machines: () => machines, shared: { places: () => ctx.sharedCompute?.places() ?? [], look: (id) => ctx.sharedCompute?.lookAt(id) ?? Promise.resolve() }, repoRoot: findRepoRoot(), pause, cardCheck: (card, asker) => ctx.cards?.(card, asker) ?? Promise.resolve(undefined), knownCards: () => knownCardLabels(ctx),
    home: config.paths?.home ?? os.homedir(), library: () => ctx.localModels, hardware: () => (real ? localHardware(ctx).read().catch(() => null) : Promise.resolve(localHardware(ctx).latest())), ...(nativeHosts.flags.compute ? { compute: () => nativeHosts.computeConsumers?.createCreativeStudioConsumer() } : {}), ...(real ? {} : { find: { roots: [] } }) }));
  ctx.sharedCompute = modules.make('collaboration', () => makeSharedCompute(ctx));
  // the Watcher (2026-11-23): every source asked through ctx when it is read, so a replaced service (a test's) is the one used
  ctx.watchers = new WatcherService({ rooms, issues: () => ctx.issues, profiles: () => ctx.localProfiles, media: () => ctx.localMedia?.generate, available: (s) => { const m = WATCH_SOURCE_INFO[s].module; return !m || modules.on(m); }, live: real,
    ...(nativeHosts.flags.fsWatch && (real || opts.nativeHostsOptions?.allowNonLiveWatch) ? { watchFolder: nativeHosts.createSafeWatcherFolderAdapter() } : {}),
    outside: {
      dataDir: config.dataDir, paused: () => !!pause.holding(),
      connections: (teamId) => {
        const { team } = rooms.teams.watcherOf(teamId);
        const permissions = new Map<string, Set<string>>();
        for (const member of team.participants) {
          if (member.removedAt) continue;
          let session;
          try { session = agents.managed?.get(member.sessionId); } catch { continue; }
          if (!session) continue;
          for (const { name } of mcpLevels(session.config)) {
            if (name === MCP_EVERY) continue;
            const runtimes = permissions.get(name) ?? new Set<string>();
            runtimes.add(session.provider);
            permissions.set(name, runtimes);
          }
        }
        return namedOwnerHttpServers(standInMcp, permissions);
      },
      ...(!real ? { runMcp: async () => { throw new Error('MCP Watcher connections require a stand-in transport in this copy.'); } } : {}),
    },
  });
  lateHealth.watchers = ctx.watchers;
  late.guide = (s) => guideTurnTools(ctx, s);
  late.issueTools = (s, a) => issueToolsFor(ctx, s, a);
  late.localTools = (s, a) => [...mediaToolsFor(ctx, s, a), ...localModelToolsFor(ctx, s, a)];
  // the Creative Studio result's actions (Phase 2, local-media/component.ts): its port, asked for at each press, whether or not
  // Image and video is on (off, its precheck refuses with the module's own words); the managed service imports none of it
  // the model comparison card's, both its types (Phase 2, local/component.ts): its downloads and set-ups as the owner's own presses
  late.componentActions = (type) => (type === STUDIO_RESULT_TYPE ? studioCards(ctx).port : MODEL_TYPES.includes(type) ? modelCards(ctx).port : type === APP_ACTION_TYPE ? appActionPort(ctx) : undefined);
  late.sharedRun = (s) => {
    const project = sharedRunToolsFor(ctx, s.id);
    if (!project?.length) return project;
    const usable = usableVaultTools(trust, s);
    return [...project, ...vaultToolsFor({ vault, trust, files, enabled: config.vault?.tools !== false }, s).filter((t) => usable.has(t.name))];
  };
  // what deserves a notification among issue changes (package D, issues/notices.ts): only while both modules run
  if (issues && notifications) connectIssueNotices(issues, notifications);
  // the setup guide keeps its own narrow settings: configure refuses a wider one (server/guide/service.ts)
  late.guideConfigure = (s, next) => guideService(ctx).configureProblem(s, next);
  Object.defineProperty(lateNews, 'service', { get: () => ctx.news });
  Object.defineProperty(lateSignIn, 'service', { get: () => ctx.signInUsage });
  // feeds in Connections (4b.4): the news reader's list in data/config.json; the reader is the module's, asked late
  ctx.feeds = new FeedsService({ dataDir: config.dataDir, config, news: () => ctx.news, moduleOn: () => modules.on('news'), registry: connections });
  // its limits and inactivity are enforced by a timer only in the real service; tests tick it themselves. The Voice
  // module's (5.2): off, nothing of data/voice/ is read and no call is recovered
  ctx.voice = modules.make('voice', () => new VoiceService(ctx, { timers: real, ...opts.voice }));
  // each module that is on makes what it runs: Home's news service, the vault's link map for the Graph, the gateway's
  // delivery key. One that is switched off makes nothing, and one that fails here is off for this run without taking the
  // service down
  modules.start(ctx, { real, ...(opts.voice ? { voice: opts.voice } : {}) });
  // Health in one place, made once every module has started or failed (5.2): a check of a module that is off, or that did
  // not start, is not listed (the gateway's three, the news sources, the remote door, the Local rows), and a module that
  // did not start is a warning of the Modules check
  ctx.health = new HealthService(healthChecks(contextSources({ config, news: newsNow, providers, agents, orchestration, vault, directWrites, pause, system, remote, signInUsage: signInNow, modules }, machine), { notify: (due) => void ctx.notifications?.health(due), moduleOn: (id) => modules.on(id) }));
  lateHealth.service = ctx.health;
  // every service's side of the pause, now that they all exist: what each runs and holds, and its own way to stop a piece
  pause.attach([...pauseSources({ runner: providers.runner, agents, rooms: () => ctx.rooms, orchestration, projects, ...(ctx.voice ? { hermes: ctx.voice.hermesPlanner } : {}) }),
    { name: 'usage-history', work: () => [], resume: () => tokenSessions.resume() },
    // the model manager's download (local/models.ts), read through ctx so a replaced manager is the one listed
    { name: 'model-download', work: () => ctx.localModels?.pauseSource().work() ?? [], cancel: (id, by) => ctx.localModels?.pauseSource().cancel?.(id, by), outcome: (id) => ctx.localModels?.pauseSource().outcome?.(id) },
    // an engine install (local/engines.ts, cockpit plan C4), listed as one job whatever step it is on
    { name: 'engine-install', work: () => ctx.localEngines?.pauseSource().work() ?? [], cancel: (id, by) => ctx.localEngines?.pauseSource().cancel?.(id, by), outcome: (id) => ctx.localEngines?.pauseSource().outcome?.(id) },
    // ComfyUI's install (local-media/comfy-install.ts, 2026-11-23), listed as one job whatever step it is on
    { name: 'comfy-install', work: () => ctx.localMedia?.installer.pauseSource().work() ?? [], cancel: (id, by) => ctx.localMedia?.installer.pauseSource().cancel?.(id, by), outcome: (id) => ctx.localMedia?.installer.pauseSource().outcome?.(id) },
    // Creative Studio's Download the missing files (local-media/fetch.ts, 2026-11-23), listed as one job whatever file it is on
    { name: 'media-download', work: () => ctx.localMedia?.fetcher.pauseSource().work() ?? [], cancel: (id, by) => ctx.localMedia?.fetcher.pauseSource().cancel?.(id, by), outcome: (id) => ctx.localMedia?.fetcher.pauseSource().outcome?.(id) }]);
  if (opts.onPrepareRestartDetach) ctx.onPrepareRestartDetach = opts.onPrepareRestartDetach;
  return ctx;
}

/** The Host values this service answers: its own port, and the dev page's only for a service started for it (devClient). */
export function allowedHosts(config: AppConfig): string[] {
  const ports = config.devClient ? [config.port, config.clientDevPort] : [config.port];
  return ports.flatMap((p) => [`127.0.0.1:${p}`, `localhost:${p}`, `[::1]:${p}`]);
}

/**
 * DNS-rebinding guard: a hostile page that rebinds its own domain to 127.0.0.1 still sends its own Host header.
 * Only loopback hosts on the app's ports are served.
 */
export function hostGuard(hosts: string[]) {
  const allowed = new Set(hosts.map((h) => h.toLowerCase()));
  return async (c: Context, next: () => Promise<void>) => {
    let host = c.req.header('host');
    if (!host) {
      try {
        host = new URL(c.req.url).host;
      } catch {
        host = '';
      }
    }
    host = host.toLowerCase();
    if (!allowed.has(host)) return c.json({ error: 'Host not allowed' }, 403);
    await next();
  };
}

/** The local listener's page origins: http:// on the loopback hosts above. */
export function loopbackOrigins(config: AppConfig): string[] {
  return allowedHosts(config).map((h) => `http://${h}`);
}

/**
 * Whether an Origin is one of the app's own pages for the listener the request came in on: the loopback origins on the
 * local listener; through the remote door (the owner, 2026-10-22) only https://<the pinned Tailscale host>. A missing Origin
 * is never trusted, and a request no listener of the app marked trusts nothing.
 */
export function trustedOrigin(c: Context, origin: string | undefined): boolean {
  return !!origin && !!c.get('listener')?.origins.includes(origin);
}

/**
 * Whether a request holds what only the app's own pages hold, which is what gets this start's approval token and makes
 * any change: through the remote door a paired device, whose cookie was checked before any route ran; on the local
 * listener the page key's cookie (lib/page-key.ts). Headers a program can simply claim (Origin, Sec-Fetch-*) are no
 * proof, and neither is having loaded a page, which any program can do.
 */
export function isAppPage(c: Context, ctx: AppContext): boolean {
  const listener = c.get('listener');
  if (!listener) return false;
  return listener.door ? !!listener.device : holdsPageKey(c.req.header('cookie'), ctx.config.port, ctx.page.key, ctx.page.session);
}

/** What a request without that proof is told. */
export const PAGE_ONLY = 'This page cannot make changes. Use the Lattice Aspect app, or open the link the service printed when it started.';
/** What a read without it is told, whatever it asked for, so the answer never says whether the thing exists. */
export const READ_PAGE_ONLY = 'Only the Lattice Aspect app can read this. Use the app, or open the link the service printed when it started.';

/** The MCP gateway's routes. Each answers only to the gateway's own delivery key (gatewayOnly, platform/mcp-inbox.ts). */
export const GATEWAY_ROUTES = '/api/platform/mcp/';
/** The tool bridge's routes (agents/managed/turn-tool-routes.ts). Each answers only to a session's own secret. */
export const TURN_TOOL_ROUTES = '/api/turn-tools';
const turnToolRoute = (path: string) => path === TURN_TOOL_ROUTES || path.startsWith(`${TURN_TOOL_ROUTES}/`);

/**
 * The reads on the local listener that need no page key, and only these (security review H2, 2026-11-10;
 * docs/INTEGRATIONS.md, "Reads need the key too"): the health route, which tells a caller without the key only that the
 * service is up and its build; the link a browser tab starts from, which checks its own code; and the service's two
 * proofs, to the page's holders (lib/page-key.ts) and to the MCP gateway (lib/delivery-proof.ts), each answering only an
 * HMAC of the caller's own nonce. Exact paths. The tool bridge's one read checks its own secret, and the client build's
 * files are served outside /api/, where this guard never runs.
 */
export const OPEN_READS: readonly string[] = ['/api/health', '/api/page/enter', '/api/page/proof', '/api/platform/mcp/proof'];

const gatewayChecks = new WeakMap<AppContext, (c: Context) => boolean>();
/** The MCP gateway's own delivery key on one of the reads it makes (platform/mcp-inbox.ts gatewayReadPath), and on no other. */
export function gatewayRead(c: Context, ctx: AppContext): boolean {
  // while the MCP gateway module is off (upgrade plan 5.2) its key opens nothing
  if (!gatewayReadPath(c.req.path) || !ctx.modules.on('mcp-gateway')) return false;
  let check = gatewayChecks.get(ctx);
  if (!check) gatewayChecks.set(ctx, (check = gatewayOnly(ctx.config.dataDir)));
  return check(c);
}

/** Whether a read may see the owner's data: what the app's pages hold (isAppPage), or the gateway's key on its own reads. */
export function mayRead(c: Context, ctx: AppContext): boolean {
  return isAppPage(c, ctx) || gatewayRead(c, ctx);
}

/**
 * Every mutation must hold what the app's pages hold (the owner, 2026-11-01; docs/INTEGRATIONS.md, "The page key"), and one
 * that names an origin must name the app's own for its listener (trustedOrigin). Through the remote door the door's
 * checks have decided the first before this runs, and every mutation must name its origin. On the local listener only
 * the gateway's routes and the tool bridge's need no key, because they check their own.
 *
 * Every read must hold it too (security review H2, 2026-11-10): the page key, or the gateway's delivery key on one of the
 * gateway's own reads (mayRead), except OPEN_READS and the tool bridge's read. Without it every path gets the same 403
 * before routing, so nothing tells whether a session, a note or a file exists. Through the door a paired device was
 * checked before any route ran.
 */
export function originGuard(ctx: AppContext) {
  return async (c: Context, next: () => Promise<void>) => {
    const method = c.req.method.toUpperCase();
    const door = c.get('listener')?.door;
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      const origin = c.req.header('origin');
      const site = c.req.header('sec-fetch-site');
      if (origin && !trustedOrigin(c, origin)) return c.json({ error: 'Origin not allowed' }, 403);
      if (!origin && door) return c.json({ error: 'Origin required' }, 403);
      if (!origin && site && site !== 'same-origin' && site !== 'none') return c.json({ error: 'Cross-site request rejected' }, 403);
      if (!door && !c.req.path.startsWith(GATEWAY_ROUTES) && !turnToolRoute(c.req.path) && !isAppPage(c, ctx)) return c.json({ error: PAGE_ONLY, code: 'FORBIDDEN' }, 403);
    } else if (!door && !OPEN_READS.includes(c.req.path) && c.req.path !== TURN_TOOL_ROUTES) {
      if (!mayRead(c, ctx)) return c.json({ error: READ_PAGE_ONLY, code: 'FORBIDDEN' }, 403);
      // a gateway read that names its assistant (upgrade plan 4b.5) is decided for that assistant: one the owner turned off
      // reads nothing. A gateway from before this sends no name, and its reads go on as before (gatewayReadRefusal).
      const refused = isAppPage(c, ctx) ? undefined : gatewayReadRefusal(c, ctx);
      if (refused) return c.json({ error: refused, code: 'TURNED_OFF' }, 403);
    }
    await next();
  };
}

/**
 * Why a read the MCP gateway makes for one assistant is refused (upgrade plan 4b.5), or undefined: the gateway names the
 * client it authenticated and the tool in two headers, set from its own authentication, never from what the assistant
 * said; the trust model decides the read for that client (TrustService.gatewayCall, which records a refusal). A read with
 * no client named is let through as before, since a gateway started before this build names none: Connections says so
 * beside an assistant that is off while the gateway runs older code.
 */
export function gatewayReadRefusal(c: Context, ctx: AppContext): string | undefined {
  const client = c.req.header(MCP_CLIENT_HEADER);
  if (client === undefined) return undefined;
  if (!TRUST_IDS.external.test(client)) return 'The gateway named a client this build cannot read, so nothing was read.';
  const tool = c.req.header(MCP_TOOL_HEADER), named = tool && TRUST_IDS.tool.test(tool) ? tool : 'gateway_read';
  try { const d = ctx.trust.gatewayCall(client, named, 'read'); return d.allow ? undefined : `${d.reason} Nothing was read.`; }
  catch (error) { return `${(error as Error).message}`; }
}

const apiHeaders = async (c: Context, next: () => Promise<void>) => {
  await next();
  c.header('Cache-Control', 'no-store');
  c.header('X-Content-Type-Options', 'nosniff');
};

export function createApp(ctx: AppContext): Hono {
  const app = new Hono();
  const hosts = allowedHosts(ctx.config);
  const local: Listener = { door: false, origins: loopbackOrigins(ctx.config) };
  app.use('*', hostGuard(hosts));
  app.use('*', async (c, next) => {
    c.set('listener', local);
    await next();
  });
  // The sole Watcher page-key exception applies to this POST on the local listener.
  app.post(WATCHER_WEBHOOK_PATH + ':id', apiHeaders, (c) => ctx.watchers?.outside?.webhook(c.req.raw) ?? c.body(null, 404));
  app.use('/api/*', originGuard(ctx));
  app.use('/api/*', apiHeaders);
  registerRoutes(app, ctx);
  return app;
}

/**
 * The remote door's app (the owner, 2026-10-22; docs/REMOTE-COMPANION.md): what Tailscale Serve forwards to the second
 * listener on 127.0.0.1. The door's checks run first (RemoteAccess.admit: the switch, the Host, HTTPS, the Tailscale
 * login, the device cookie). Without a paired device only the pairing page, its script and the pair and claim routes
 * answer: other API calls get 401 and pages get the pairing page. A paired device gets every route and page the PC has,
 * with the same headers and its own HTTPS origin in place of the loopback ones, and each change it makes is recorded.
 * The client build's files go to it gzipped when its browser accepts that (remote/compress.ts, 2026-11-10).
 */
export function createRemoteApp(ctx: AppContext, opts: { clientDir?: string } = {}): Hono {
  // only while the Remote door module is on (upgrade plan 5.2): start.ts makes no door otherwise
  const remote = ctx.remote;
  if (!remote) throw new Error('The remote door module is switched off, so there is no door to serve.');
  const app = new Hono();
  const clientDir = opts.clientDir ?? path.join(ctx.config.appRoot, 'dist', 'client');
  app.use('*', async (c, next) => {
    const a = remote.admit({ host: c.req.header('host'), proto: c.req.header('x-forwarded-proto'), login: c.req.header('tailscale-user-login'), cookie: c.req.header('cookie'), from: c.req.header('x-forwarded-for') });
    if (!a.ok) return c.json({ error: a.error, code: a.code }, a.status);
    const method = c.req.method.toUpperCase(), where = c.req.path;
    c.set('listener', { door: true, origins: [a.origin], tailscale: { host: a.host, login: a.login, ...(a.from ? { from: a.from } : {}) }, ...(a.device ? { device: { id: a.device.id, name: a.device.name } } : {}) });
    if (!a.device) {
      const pairing = (method === 'POST' && where === '/api/remote/pair') || (method === 'GET' && /^\/api\/remote\/claim\/[a-z0-9]{1,40}$/.test(where));
      if (pairing) {
        await next();
        return;
      }
      if (where.startsWith('/api/') || (method !== 'GET' && method !== 'HEAD')) return c.json({ error: 'This device is not paired with Lattice Aspect. Open the page to pair it.', code: 'REMOTE_UNPAIRED' }, 401);
      const name = PAIRING_FILES.find((f) => where === `/${f}`) ?? 'remote-pair.html';
      return pairingFile(c, [clientDir, path.join(ctx.config.appRoot, 'client', 'public')], name);
    }
    remote.seen(a.device);
    await next();
    const token = deviceToken(c.req.header('cookie'));
    if (token && remote.renewIfDue(a.device)) c.header('Set-Cookie', deviceCookie(token), { append: true });
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS' && c.res.status < 400 && !where.startsWith('/api/remote/')) remote.recordAction(a.device, method, where, c.res.status);
  });
  // gzip for a paired device, only for the answers remote/compress.ts lists (the client build's files and the
  // changelog); the local listener's app never has this, and what an unpaired device gets was answered above, before it
  app.use('*', doorCompression());
  app.use('/api/*', originGuard(ctx));
  app.use('/api/*', apiHeaders);
  registerRoutes(app, ctx);
  // the terminal panel's socket is wss:// on the door's own host, which 'self' does not name in every browser
  serveClient(app, clientDir, { door: true, csp: (c) => PAGE_CSP.replace("connect-src 'self'", `connect-src 'self' ${(c.get('listener')?.origins[0] ?? '').replace(/^https:/, 'wss:')}`) });
  return app;
}

/**
 * What an unpaired device may load through the door: the pairing page's script, and the Home Screen app's manifest and
 * icons (2026-10-22), which browsers fetch without cookies. Any other page path is the pairing page.
 */
const PAIRING_FILES = ['remote-pair.js', 'manifest.webmanifest', 'apple-touch-icon.png', 'icon-192.png', 'icon-512.png'] as const;

/** The pairing page and the files above, from the build (or the source in development and tests), with the pages' headers. */
function pairingFile(c: Context, dirs: string[], name: (typeof PAIRING_FILES)[number] | 'remote-pair.html') {
  const file = dirs.map((d) => path.join(d, name)).find((f) => fs.existsSync(f));
  if (!file) return c.text('The pairing page is missing from this build of Lattice Aspect.', 404);
  const page = name.endsWith('.html');
  c.header('Content-Type', STATIC_TYPES[path.extname(name)]!);
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Cache-Control', 'no-store');
  if (page) c.header('Content-Security-Policy', PAGE_CSP);
  return c.body(fs.readFileSync(file));
}

const STATIC_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  // pdf.js's worker is a module script, and its image decoders are WebAssembly (the Media panel's PDFs, 2026-10-27)
  '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.ttf': 'font/ttf',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.map': 'application/json',
};

const PAGE_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
/**
 * The local listener's pages (a browser tab on the PC) may also frame a page on 127.0.0.1 over http: the Advanced Workflow
 * Editor shows the ComfyUI the app started (http://127.0.0.1:<its port>) in a frame there (2026-11-22, docs/LOCAL-MEDIA.md,
 * docs/NETWORK.md). A port cannot be named ahead of time (a profile takes any from 1025 to 65535), so the source is that
 * host on any port; no other host, https or address is added, and the policy's other directives are as before. The framed
 * page is another origin: it reaches nothing of the app's page, and the app's own pages still refuse to be framed
 * (frame-ancestors 'none'). The remote door's pages and the pairing page keep PAGE_CSP: there 127.0.0.1 is the device's own.
 */
export const LOCAL_PAGE_CSP = `${PAGE_CSP}; frame-src 'self' http://127.0.0.1:*`;

/**
 * Serve the built client (dist/client) with an SPA fallback. Paths are resolved strictly inside the build folder.
 * csp: the remote door's pages add their own wss:// host to PAGE_CSP; without it, the local listener's LOCAL_PAGE_CSP.
 * door: the remote door's app, the only one that serves the touch view (remote/touch.ts); everywhere else its paths are 404.
 */
export function serveClient(app: Hono, distClient: string, opts: { csp?: (c: Context) => string; door?: boolean } = {}): boolean {
  const index = path.join(distClient, 'index.html');
  if (!fs.existsSync(index)) return false;
  app.get('*', (c) => {
    if (c.req.path.startsWith('/api/')) return c.json({ error: 'Not found' }, 404);
    let rel = '';
    try {
      rel = decodeURIComponent(c.req.path).replace(/^\/+/, '');
    } catch {
      return c.text('Bad request', 400);
    }
    let file = index;
    if (isTouchPath(rel)) {
      const touch = path.join(distClient, TOUCH_FILE);
      if (!opts.door) return c.text(TOUCH_LOCAL_ONLY, 404);
      if (!fs.existsSync(touch)) return c.text('The touch view is missing from this build of Lattice Aspect.', 404);
      file = touch;
    } else if (rel) {
      try {
        const abs = resolveUnderRoot(distClient, rel);
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) file = abs;
      } catch {
        return c.text('Not found', 404);
      }
    }
    const ext = path.extname(file).toLowerCase();
    c.header('Content-Type', STATIC_TYPES[ext] ?? 'application/octet-stream');
    c.header('X-Content-Type-Options', 'nosniff');
    // every page (the app and its blank popout page) carries the same policy
    if (file === index || ext === '.html') {
      c.header('Content-Security-Policy', opts.csp?.(c) ?? LOCAL_PAGE_CSP);
      c.header('Cache-Control', 'no-store');
    } else if (rel.startsWith('assets/')) {
      c.header('Cache-Control', 'public, max-age=31536000, immutable');
    }
    return c.body(fs.readFileSync(file));
  });
  return true;
}
