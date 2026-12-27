import { resolveInstallChannel } from '../../shared/install-channel.js';

export const NATIVE_HOSTS_SWITCH = 'LATTICE_NATIVE_HOSTS' as const;
export const NATIVE_PROCESS_HOST_SWITCH = 'LATTICE_NATIVE_PROCESS_HOST' as const;
export const NATIVE_WATCHER_SWITCH = 'LATTICE_NATIVE_WATCHER' as const;
export const NATIVE_TERMINAL_HOST_SWITCH = 'LATTICE_NATIVE_TERMINAL_HOST' as const;
export const NATIVE_RUNTIME_HOST_SWITCH = 'LATTICE_NATIVE_RUNTIME_HOST' as const;
export const NATIVE_RUNTIME_HOST_ROUTE_SWITCH = 'LATTICE_NATIVE_RUNTIME_HOST_ROUTE' as const;
export const NATIVE_SHADOW_DB_SWITCH = 'LATTICE_NATIVE_SHADOW_DB' as const;
export const NATIVE_PROVIDER_V3_SWITCH = 'LATTICE_NATIVE_PROVIDER_V3' as const;
export const NATIVE_ORCHESTRATION_SWITCH = 'LATTICE_NATIVE_ORCHESTRATION' as const;
/** Voice-to-Swarm (`swarm_*` voice actions and the Swarm summary in a voice overview): its own switch, OFF by default in
 * both `v1` and `v2` and never turned on by the Swarm engine's switch (the owner, 2026-12-10); it acts only while the engine is
 * on too. Opt in with `LATTICE_NATIVE_VOICE_SWARM=on`, desktop `--voice-swarm` (v2 only) or `launch-v2.ps1 -VoiceSwarmOn`;
 * `--no-voice-swarm` / `-VoiceSwarmOff` force it off. */
export const NATIVE_VOICE_SWARM_SWITCH = 'LATTICE_NATIVE_VOICE_SWARM' as const;
export const NATIVE_WORKTREE_POOL_SWITCH = 'LATTICE_NATIVE_WORKTREE_POOL' as const;
export const NATIVE_HEADLESS_HOST_SWITCH = 'LATTICE_NATIVE_HEADLESS_HOST' as const;
export const NATIVE_COMPUTE_SWITCH = 'LATTICE_NATIVE_COMPUTE' as const;
/** Track 3 switch routing ACP/Codex/Antigravity provider processes behind the Win32 broker (defaults ON in `v2` only when `processHost` is on; OFF by default in `v1`/`main` and when `LATTICE_NATIVE_HOSTS=off` or `LATTICE_NATIVE_PROCESS_HOST=off`; always overrideable via `LATTICE_NATIVE_PROVIDER_BROKER=on|off`, `--provider-broker`, `--no-provider-broker`, `-ProviderBrokerOn`, or `-ProviderBrokerOff`). */
export const NATIVE_PROVIDER_BROKER_SWITCH = 'LATTICE_NATIVE_PROVIDER_BROKER' as const;
/** Track 4 switch enabling persistent-agent SQLite registry reads (defaults ON in `v2` only when `shadowDb` is on; OFF by default in `v1`/`main` and when `LATTICE_NATIVE_SHADOW_DB=off`; overrideable via `LATTICE_NATIVE_AGENT_REGISTRY_READ=on|off`, `--agent-registry-read`, `--no-agent-registry-read`, `-AgentRegistryReadOn`, or `-AgentRegistryReadOff`; JSON remains truth). */
export const NATIVE_AGENT_REGISTRY_READ_SWITCH = 'LATTICE_NATIVE_AGENT_REGISTRY_READ' as const;
/** Opt-in Track 4 switch selecting SQLite authoritative persistent agent/session storage behind OrchestrationStore (OFF by default in both v1 and v2; JSON remains default). */
export const NATIVE_AGENTS_SQLITE_SWITCH = 'LATTICE_NATIVE_AGENTS_SQLITE' as const;
/** Opt-in Track 5 switch selecting SQLite room storage behind RoomService's storage interface (OFF by default in both v1 and v2; JSON remains default). */
export const NATIVE_ROOMS_SQLITE_SWITCH = 'LATTICE_NATIVE_ROOMS_SQLITE' as const;
/** Track 5 switch enabling observe-only rooms delivery compare mode beside legacy code (defaults ON in `v2` only; OFF by default in `v1`/`main`; overrideable via `LATTICE_NATIVE_ROOMS_COMPARE=on|off`, `--rooms-compare`, `--no-rooms-compare`, `-RoomsCompareOn`, or `-RoomsCompareOff`). */
export const NATIVE_ROOMS_COMPARE_SWITCH = 'LATTICE_NATIVE_ROOMS_COMPARE' as const;
/** Track 6 switch letting WorktreeService request prepared worktrees from WorktreePrepPool with direct fallback (OFF by default everywhere since 2026-12-21; overrideable via `LATTICE_NATIVE_WORKTREE_POOL_USE=on|off`, `--no-worktree-pool`, or `-WorktreePoolOff`). */
export const NATIVE_WORKTREE_POOL_USE_SWITCH = 'LATTICE_NATIVE_WORKTREE_POOL_USE' as const;
/** Explicit Vitest/non-live test opt-in required alongside `LATTICE_NATIVE_PROVIDER_V3=on` so S7.2 stray-env isolation stays intact. */
export const NATIVE_TEST_ALLOW_PROVIDER_V3_SWITCH = 'LATTICE_TEST_ALLOW_PROVIDER_V3' as const;

export interface NativeHostFlags {
  readonly processHost: boolean;
  readonly fsWatch: boolean;
  readonly terminalHost: boolean;
  /** Out-of-process Checkpoint C1 provider runtime host; defaults ON in `v2` only when `processHost` is on (and `LATTICE_NATIVE_HOSTS` is not `off`), OFF by default in `v1`/`main`, always overrideable via `LATTICE_NATIVE_RUNTIME_HOST=on|off`. */
  readonly runtimeHost: boolean;
  /** Strictly additive shadow SQLite worker only; legacy JSON remains sole authoritative writer. */
  readonly shadowDb: boolean;
  /** Option 3 Provider V3 facade; defaults ON in the `v2` channel only, OFF by default in `v1`/`main`, always overrideable via `LATTICE_NATIVE_PROVIDER_V3=on|off`. */
  readonly providerV3: boolean;
  /** WP-4 Track C orchestration v2 store/bridge: the Swarm engine and its agent wakes; defaults ON in the `v2` channel only (the owner, 2026-12-10), OFF by default in `v1`/`main`, always overrideable via `LATTICE_NATIVE_ORCHESTRATION=on|off`, desktop `--no-orchestration` or `launch-v2.ps1 -OrchestrationOff`. Voice-to-Swarm is not part of it (`voiceSwarm`). */
  readonly orchestrationV2: boolean;
  /** Voice-to-Swarm (`swarm_*` voice actions); its own switch, OFF by default in both `v1` and `v2`, never turned on by `orchestrationV2`, and acting only while `orchestrationV2` is on (`LATTICE_NATIVE_VOICE_SWARM=on|off`). */
  readonly voiceSwarm: boolean;
  /** WP-5 Track D worktree prep pool & revision-bound review store; defaults ON in `v2` only (cap 1 prepared per bound repo), OFF by default in `v1`/`main`, always overrideable via `LATTICE_NATIVE_WORKTREE_POOL=on|off`. */
  readonly worktreePool: boolean;
  /** Opt-in WP-6 Track E local/loopback headless host foundation (strictly OFF by default; zero remote infra deployed). */
  readonly headlessHost: boolean;
  /** Opt-in WP-7 Track F ephemeral compute allocation foundation with fixture provider (strictly OFF by default; zero remote infra). */
  readonly compute: boolean;
  /** Track 3 provider-process broker routing; defaults ON in `v2` only when `processHost` is on, OFF in `v1`/`main`, always overrideable via `LATTICE_NATIVE_PROVIDER_BROKER=on|off`. */
  readonly providerBroker: boolean;
  /** Track 4 SQLite agent-registry read path; defaults ON in `v2` only when `shadowDb` is on, OFF by default in `v1`/`main`, always overrideable via `LATTICE_NATIVE_AGENT_REGISTRY_READ=on|off`. */
  readonly agentRegistryRead: boolean;
  /** Opt-in Track 4 SQLite authoritative persistent agent/session storage backend (strictly OFF by default in both `v1` and `v2`). */
  readonly agentsSqlite: boolean;
  /** Opt-in Track 5 SQLite RoomService storage backend (strictly OFF by default in both `v1` and `v2`). */
  readonly roomsSqlite: boolean;
  /** Track 5 observe-only rooms delivery compare mode; defaults ON in `v2` only, OFF by default in `v1`/`main`, always overrideable via `LATTICE_NATIVE_ROOMS_COMPARE=on|off`. */
  readonly roomsCompare: boolean;
  /** Track 6 live WorktreeService -> WorktreePrepPool usage; OFF by default everywhere since 2026-12-21, overrideable via `LATTICE_NATIVE_WORKTREE_POOL_USE=on|off`. */
  readonly worktreePoolUse: boolean;
}

export const DEFAULT_NATIVE_HOST_FLAGS: Readonly<NativeHostFlags> = {
  processHost: false,
  fsWatch: false,
  terminalHost: false,
  runtimeHost: false,
  shadowDb: false,
  providerV3: false,
  orchestrationV2: false,
  voiceSwarm: false,
  worktreePool: false,
  headlessHost: false,
  compute: false,
  providerBroker: false,
  agentRegistryRead: false,
  agentsSqlite: false,
  roomsSqlite: false,
  roomsCompare: false,
  worktreePoolUse: false,
};

function parseBoolEnv(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (!v) return undefined;
  if (v === '1' || v === 'true' || v === 'on' || v === 'yes') return true;
  if (v === '0' || v === 'false' || v === 'off' || v === 'no') return false;
  return undefined;
}

/** Live activation tracks (A1 process/watcher/terminal, A2 Provider V3, B single-owner shadow DB) default ON in side-by-side `v2` only; `v1` and `main` stay OFF by default. */
export function defaultV2LiveTracksForEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveInstallChannel({ env }) === 'v2';
}

/** Provider V3 defaults ON in the side-by-side `v2` channel only; `v1` and `main` remain OFF by default. */
export function defaultProviderV3ForEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return defaultV2LiveTracksForEnv(env);
}

/** Checkpoint C1 out-of-process runtime host routing: defaults ON in `v2` only when `runtimeHost` is on and OFF in `v1`/`main`; explicit `LATTICE_NATIVE_RUNTIME_HOST_ROUTE=on|off` always wins. */
export function isRuntimeHostRoutingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const explicit = parseBoolEnv(env[NATIVE_RUNTIME_HOST_ROUTE_SWITCH]);
  if (explicit !== undefined) return explicit;
  return defaultV2LiveTracksForEnv(env) && readNativeHostFlags(env).runtimeHost;
}

/** Track 3 provider-process broker routing: defaults ON in `v2` only when `processHost` is on and OFF in `v1`/`main`; explicit `LATTICE_NATIVE_PROVIDER_BROKER=on|off` always wins. */
export function isProviderBrokerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return readNativeHostFlags(env).providerBroker;
}

/** Track 4 persistent-agent SQLite registry read path: defaults ON in `v2` only when `shadowDb` is on and OFF in `v1`/`main`; explicit `LATTICE_NATIVE_AGENT_REGISTRY_READ=on|off` always wins. */
export function isAgentRegistryReadEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return readNativeHostFlags(env).agentRegistryRead;
}

/** Voice-to-Swarm: its own explicit switch, OFF by default in both v1 and v2 and not implied by the Swarm engine's switch. */
export function isVoiceSwarmEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return readNativeHostFlags(env).voiceSwarm;
}

/** Explicit opt-in for selecting SQLite authoritative persistent agent/session storage (default OFF in both v1 and v2). */
export function isAgentsSqliteEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseBoolEnv(env[NATIVE_AGENTS_SQLITE_SWITCH]) === true;
}

/** Explicit opt-in for selecting the SQLite RoomService storage backend (default OFF in both v1 and v2). */
export function isRoomsSqliteEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseBoolEnv(env[NATIVE_ROOMS_SQLITE_SWITCH]) === true;
}

/** Track 5 observe-only rooms delivery compare mode beside legacy code: defaults ON in `v2` only, OFF in `v1`/`main`; explicit `LATTICE_NATIVE_ROOMS_COMPARE=on|off` always wins. */
export function isRoomsCompareEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return readNativeHostFlags(env).roomsCompare;
}

/** Track 6 live WorktreeService -> WorktreePrepPool usage: OFF by default everywhere since 2026-12-21; explicit `LATTICE_NATIVE_WORKTREE_POOL_USE=on|off` always wins. */
export function isWorktreePoolUseEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return readNativeHostFlags(env).worktreePoolUse;
}

/**
 * Reads feature-switch flags for WP-2..WP-8 native host integration.
 * - On `v1`/`main`: ALL flags default OFF so today's runtime runs unchanged unless explicitly opted in.
 * - On `v2` (`LATTICE_INSTALL_CHANNEL=v2`): `processHost`, `fsWatch`, `terminalHost`, `runtimeHost` (and
 *   default runtime-host routing via `isRuntimeHostRoutingEnabled`, when `processHost` is on and
 *   `LATTICE_NATIVE_HOSTS` is not `off`), `shadowDb`, `providerV3`, `providerBroker` (when `processHost`
 *   is on), `worktreePool` (cap 1 prepared per bound repo; it prepares nothing until `worktreePoolUse` is on),
 *   `roomsCompare`, `orchestrationV2` (the Swarm engine: dispatch and mailbox wakes; the owner, 2026-12-10), and
 *   `agentRegistryRead` (when `shadowDb` is on) default ON (each individually reversible via
 *   `--no-*`, `launch-v2.ps1 -*Off`, or `LATTICE_NATIVE_*=off`; turning `LATTICE_NATIVE_HOSTS=off` or
 *   `LATTICE_NATIVE_PROCESS_HOST=off` also turns the default `providerBroker` and `runtimeHost` off unless
 *   explicitly opted in, `LATTICE_NATIVE_RUNTIME_HOST_ROUTE=off` keeps standby `runtimeHost` without routing,
 *   `LATTICE_NATIVE_SHADOW_DB=off` also turns default `agentRegistryRead` off unless explicitly opted in,
 *   and `LATTICE_NATIVE_AGENT_REGISTRY_READ=off` keeps `shadowDb` on without registry reads).
 *   `voiceSwarm` (the `swarm_*` Voice-to-Swarm actions, its own switch since 2026-12-10, never implied by
 *   `orchestrationV2`), `headlessHost`, `compute`, `roomsSqlite` and, since 2026-12-21, `worktreePoolUse` are OFF by
 *   default in both `v1` and `v2`. Preparing spare working copies ahead of time cost far more writing and quitting time
 *   than it saved a teammate; `LATTICE_NATIVE_WORKTREE_POOL_USE=on` turns it on, and spares left behind are still cleared.
 * - `LATTICE_NATIVE_HOSTS=on` enables `processHost`, `fsWatch`, `terminalHost`, `runtimeHost`; `off` turns those
 *   four off (and therefore the `v2` `providerBroker` and `runtimeHost` defaults, unless explicitly opted in)
 *   without toggling `providerV3`, `shadowDb`, `orchestrationV2`, `worktreePool`, `roomsCompare`, or per-track opt-ins.
 */
export function readNativeHostFlags(env: NodeJS.ProcessEnv = process.env): NativeHostFlags {
  const masterRaw = String(env[NATIVE_HOSTS_SWITCH] ?? '').trim().toLowerCase();
  const isV2 = defaultV2LiveTracksForEnv(env);
  const masterOff = masterRaw === '0' || masterRaw === 'false' || masterRaw === 'off' || masterRaw === 'no';
  let processHost = isV2;
  let fsWatch = isV2;
  let terminalHost = isV2;
  let runtimeHostFromMaster = false;
  let shadowDb = isV2;
  let providerV3 = isV2;
  let orchestrationV2 = isV2;
  let voiceSwarm = false;
  let worktreePool = isV2;
  let headlessHost = false;
  let compute = false;
  let providerBrokerFromToken = false;
  let agentsSqlite = false;
  let roomsSqlite = false;
  let roomsCompare = isV2;

  if (masterRaw === '1' || masterRaw === 'true' || masterRaw === 'on' || masterRaw === 'yes' || masterRaw === 'all') {
    processHost = true;
    fsWatch = true;
    terminalHost = true;
    runtimeHostFromMaster = true;
  } else if (masterOff) {
    processHost = false;
    fsWatch = false;
    terminalHost = false;
  } else if (masterRaw) {
    const tokens = new Set(masterRaw.split(',').map((s) => s.trim()).filter(Boolean));
    if (tokens.has('process') || tokens.has('process-host')) processHost = true;
    if (tokens.has('watcher') || tokens.has('fs-watch') || tokens.has('fswatch')) fsWatch = true;
    if (tokens.has('terminal') || tokens.has('terminal-host')) terminalHost = true;
    if (tokens.has('runtime') || tokens.has('runtime-host')) runtimeHostFromMaster = true;
    if (tokens.has('shadow-db') || tokens.has('shadowdb')) shadowDb = true;
    if (tokens.has('provider-v3') || tokens.has('providerv3')) providerV3 = true;
    if (tokens.has('orchestration') || tokens.has('orchestration-v2')) orchestrationV2 = true;
    if (tokens.has('voice-swarm')) voiceSwarm = true;
    if (tokens.has('worktree-pool') || tokens.has('worktrees')) worktreePool = true;
    if (tokens.has('headless-host') || tokens.has('headless')) headlessHost = true;
    if (tokens.has('compute')) compute = true;
    if (tokens.has('provider-broker')) providerBrokerFromToken = true;
  }

  const pOv = parseBoolEnv(env[NATIVE_PROCESS_HOST_SWITCH]);
  if (pOv !== undefined) processHost = pOv;
  const wOv = parseBoolEnv(env[NATIVE_WATCHER_SWITCH]);
  if (wOv !== undefined) fsWatch = wOv;
  const tOv = parseBoolEnv(env[NATIVE_TERMINAL_HOST_SWITCH]);
  if (tOv !== undefined) terminalHost = tOv;
  const rOv = parseBoolEnv(env[NATIVE_RUNTIME_HOST_SWITCH]);
  const runtimeHost = rOv !== undefined ? rOv : (runtimeHostFromMaster ? true : (masterOff ? false : (isV2 && processHost)));
  const sOv = parseBoolEnv(env[NATIVE_SHADOW_DB_SWITCH]);
  if (sOv !== undefined) shadowDb = sOv;
  const v3Ov = parseBoolEnv(env[NATIVE_PROVIDER_V3_SWITCH]);
  if (v3Ov !== undefined) providerV3 = v3Ov;
  const oOv = parseBoolEnv(env[NATIVE_ORCHESTRATION_SWITCH]);
  if (oOv !== undefined) orchestrationV2 = oOv;
  const vsOv = parseBoolEnv(env[NATIVE_VOICE_SWARM_SWITCH]);
  if (vsOv !== undefined) voiceSwarm = vsOv;
  const wpOv = parseBoolEnv(env[NATIVE_WORKTREE_POOL_SWITCH]);
  if (wpOv !== undefined) worktreePool = wpOv;
  const hhOv = parseBoolEnv(env[NATIVE_HEADLESS_HOST_SWITCH]);
  if (hhOv !== undefined) headlessHost = hhOv;
  const cOv = parseBoolEnv(env[NATIVE_COMPUTE_SWITCH]);
  if (cOv !== undefined) compute = cOv;
  const pbOv = parseBoolEnv(env[NATIVE_PROVIDER_BROKER_SWITCH]);
  const providerBroker = pbOv !== undefined ? pbOv : (providerBrokerFromToken ? true : (isV2 && processHost));
  const arrOv = parseBoolEnv(env[NATIVE_AGENT_REGISTRY_READ_SWITCH]);
  const agentRegistryRead = arrOv !== undefined ? arrOv : (isV2 && shadowDb);
  const asOv = parseBoolEnv(env[NATIVE_AGENTS_SQLITE_SWITCH]);
  if (asOv !== undefined) agentsSqlite = asOv;
  const rsOv = parseBoolEnv(env[NATIVE_ROOMS_SQLITE_SWITCH]);
  if (rsOv !== undefined) roomsSqlite = rsOv;
  const rcOv = parseBoolEnv(env[NATIVE_ROOMS_COMPARE_SWITCH]);
  if (rcOv !== undefined) roomsCompare = rcOv;
  const wpuOv = parseBoolEnv(env[NATIVE_WORKTREE_POOL_USE_SWITCH]);
  const worktreePoolUse = wpuOv ?? false;
  if (worktreePoolUse && wpOv !== false) worktreePool = true;

  return {
    processHost,
    fsWatch,
    terminalHost,
    runtimeHost,
    shadowDb,
    providerV3,
    orchestrationV2,
    voiceSwarm,
    worktreePool,
    headlessHost,
    compute,
    providerBroker,
    agentRegistryRead,
    agentsSqlite,
    roomsSqlite,
    roomsCompare,
    worktreePoolUse,
  };
}

export function anyNativeHostEnabled(flags: NativeHostFlags): boolean {
  return flags.processHost || flags.fsWatch || flags.terminalHost || flags.runtimeHost || flags.shadowDb || flags.providerV3 || flags.orchestrationV2 || flags.worktreePool || flags.headlessHost || flags.compute || flags.agentsSqlite;
}

/**
 * Returns `true` ONLY when BOTH `LATTICE_NATIVE_PROVIDER_V3=on` AND `LATTICE_TEST_ALLOW_PROVIDER_V3=on`
 * are explicitly set in `env`. Preserves S7.2 isolation (stray ambient `LATTICE_NATIVE_HOSTS` or
 * `LATTICE_NATIVE_PROVIDER_V3` alone is ignored in non-live Vitest contexts).
 */
export function isTestProviderV3Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseBoolEnv(env[NATIVE_PROVIDER_V3_SWITCH]) === true
    && parseBoolEnv(env[NATIVE_TEST_ALLOW_PROVIDER_V3_SWITCH]) === true;
}
