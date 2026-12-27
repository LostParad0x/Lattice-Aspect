import type { RuntimeDriverKey, SessionOpenSpec } from './contract.js';
import type { ProviderV3Facade } from './facade.js';
import type { ProviderRegistry, RegisterDriverOptions } from './registry.js';
import type { RuntimeSpec } from '../../agents/managed/contract.js';
import type { AcpMcpServerDefinition, AcpToolBridgeConfig } from './drivers/acp-dialects.js';
import { AcpDriver, type AcpDriverOptions } from './drivers/acp-driver.js';
import { AntigravityPerTurnDriver, type AntigravityPerTurnDriverOptions } from './drivers/antigravity-perturn-driver.js';
import { ClaudeV3Driver, type ClaudeDriverOptions, type ClaudePolicyContext } from './drivers/claude-driver.js';
import { CodexV3Driver, type CodexDriverOptions } from './drivers/codex-driver.js';
import { LocalStrataDriver, type LocalStrataDriverOptions } from './drivers/local-driver.js';
import type { ProviderBrokerOptions } from './drivers/provider-broker.js';

export * from './contract.js';
export * from './registry.js';
export * from './ledger.js';
export * from './core.js';
export * from './migration.js';
export * from './facade.js';
export * from './drivers/claude-driver.js';
export * from './drivers/codex-pool.js';
export * from './drivers/codex-driver.js';
export * from './drivers/acp-dialects.js';
export * from './drivers/acp-driver.js';
export * from './drivers/antigravity-perturn-driver.js';
export * from './drivers/local-driver.js';
export * from './drivers/provider-broker.js';

export interface DefaultV3DriversOptions {
  /** Required explicit `dataDir` for Local · Strata, ACP disk-backed guards, and `SendLedger` (NEVER defaults to `os.tmpdir()`). */
  readonly dataDir: string;
  /** Passed to `register()` / `registerDriver()`. */
  readonly replace?: boolean;
  readonly claude?: ClaudeDriverOptions;
  readonly codex?: CodexDriverOptions;
  /**
   * `'acp-with-fallback'` (default) registers persistent `AcpDriver({ dialect: 'antigravity' })`,
   * which automatically delegates `project-restricted` and unverified `agy acp` sessions in Phase 0
   * to `AntigravityPerTurnDriver`. `'per-turn'` registers `AntigravityPerTurnDriver` directly.
   */
  readonly antigravityMode?: 'acp-with-fallback' | 'per-turn';
  readonly antigravity?: Omit<AcpDriverOptions, 'dialect'>;
  readonly antigravityPerTurn?: AntigravityPerTurnDriverOptions;
  readonly grok?: Omit<AcpDriverOptions, 'dialect'>;
  readonly opencode?: Omit<AcpDriverOptions, 'dialect'>;
  readonly localStrata?: Partial<LocalStrataDriverOptions>;
  readonly localHermes?: Omit<AcpDriverOptions, 'dialect'>;
  /** Rust Win32 broker options (`LATTICE_NATIVE_PROVIDER_BROKER`: defaults ON in `v2`, OFF in `v1`). */
  readonly providerBroker?: ProviderBrokerOptions;
}

export interface DefaultV3DriverSet {
  readonly keys: readonly RuntimeDriverKey[];
  readonly drivers: {
    readonly claude: ClaudeV3Driver;
    readonly codex: CodexV3Driver;
    readonly antigravity: AcpDriver | AntigravityPerTurnDriver;
    readonly grok: AcpDriver;
    readonly opencode: AcpDriver;
    readonly localStrata: LocalStrataDriver;
    readonly localHermes: AcpDriver;
  };
}

const DEFAULT_STRATA_LOOPBACK_URL = 'http://127.0.0.1:8080';

function defaultClaudePolicyContext(spec: SessionOpenSpec): Partial<ClaudePolicyContext> {
  return {
    ...(spec.searchProtected ? { searchProtected: spec.searchProtected } : {}),
    ...(spec.vaultRead ? { vaultReadPath: spec.vaultRead.path } : {}),
    ...(spec.vaultWrite ? { vaultWritePath: spec.vaultWrite.path } : {}),
    ...(spec.mcpServers ? { mcpServers: spec.mcpServers } : {}),
    ...(spec.mcpReadTools ? { mcpReadTools: spec.mcpReadTools } : {}),
    ...(spec.contextServer ? { contextServer: spec.contextServer as unknown as Record<string, unknown> } : {}),
    ...(spec.stagedSkills ? { stagedSkills: spec.stagedSkills } : {}),
    ...(spec.transcriptRestore ? { transcriptRestore: spec.transcriptRestore } : {}),
    ...(spec.onBackgroundShellHandoff ? { onBackgroundShellHandoff: spec.onBackgroundShellHandoff } : {}),
    ...(spec.keptRoom
      ? {
          keptRoom: () => {
            const room = spec.keptRoom!();
            if (room && typeof (room as Promise<unknown>).then === 'function') {
              return (room as Promise<{ readonly conversation: number; readonly all: number }>).then((r) => ({
                conversation: r.conversation > 0,
                all: r.all > 0,
              }));
            }
            const sync = room as { readonly conversation: number; readonly all: number };
            return { conversation: sync.conversation > 0, all: sync.all > 0 };
          },
        }
      : {}),
    // Never widen via `networkGranted: true`; pass the real destination grant through for destination-checked enforcement.
    ...(spec.networkGrant ? { networkGrant: spec.networkGrant,
      ...(spec.networkGrant.destinationOnly ? {} : { network: { ...spec.networkGrant, scopes: [...spec.networkGrant.scopes] } }) } : {}),
  };
}

function defaultAcpSessionPolicy(spec: SessionOpenSpec) {
  const toBridge = (b: NonNullable<SessionOpenSpec['toolBridge']>): AcpToolBridgeConfig => ({
    name: b.name,
    command: b.command,
    args: [...b.args],
    env: { ...(b.env ?? {}) },
    ...(b.folder ? { folder: b.folder } : {}),
  });
  return {
    ...(spec.mcpServers ? { mcpServers: spec.mcpServers as Readonly<Record<string, AcpMcpServerDefinition>> } : {}),
    ...(spec.toolBridge ? { toolBridge: toBridge(spec.toolBridge) } : {}),
    ...(spec.emptyBridge ? { emptyBridge: toBridge(spec.emptyBridge) } : {}),
    ...(spec.vaultRead ? { vaultRead: spec.vaultRead } : {}),
    ...(spec.vaultWrite
      ? {
          vaultWrite: {
            path: spec.vaultWrite.path,
            ...(spec.vaultWrite.writer !== undefined ? { writer: spec.vaultWrite.writer } : {}),
          },
        }
      : {}),
    ...(spec.protectedRoots ? { protectedRoots: spec.protectedRoots } : {}),
    ...(spec.searchProtected ? { searchProtected: spec.searchProtected } : {}),
  };
}

function defaultStrataRuntimeMcp(spec: SessionOpenSpec): Pick<RuntimeSpec, 'mcpServers' | 'mcpReadTools' | 'mcpMissing' | 'mcpRefused'> | undefined {
  if (!spec.mcpServers && !spec.mcpReadTools && !spec.mcpMissing && !spec.mcpRefused) return undefined;
  return {
    ...(spec.mcpServers ? { mcpServers: spec.mcpServers as RuntimeSpec['mcpServers'] } : {}),
    ...(spec.mcpReadTools
      ? { mcpReadTools: Object.fromEntries(Object.entries(spec.mcpReadTools).map(([k, v]) => [k, [...v]])) }
      : {}),
    ...(spec.mcpMissing ? { mcpMissing: { ...spec.mcpMissing } } : {}),
    ...(spec.mcpRefused ? { mcpRefused: spec.mcpRefused } : {}),
  };
}

function composeAcpPolicy(
  override?: AcpDriverOptions['resolveSessionPolicy'],
): NonNullable<AcpDriverOptions['resolveSessionPolicy']> {
  return (spec) => ({
    ...defaultAcpSessionPolicy(spec),
    ...(override?.(spec) ?? {}),
  });
}

/**
 * Registers all supported Lattice Aspect v3 provider drivers (`claude`, `codex`, `antigravity`,
 * `grok`, `opencode`, `local-strata`, and `local-hermes`) on a `ProviderRegistry` or
 * `ProviderV3Facade` with startup-validated capabilities and zero unimplemented methods.
 * Requires an explicit non-empty `options.dataDir` (never defaults to `os.tmpdir()`).
 */
export function registerDefaultV3Drivers(
  registryOrFacade: ProviderRegistry | ProviderV3Facade,
  options: DefaultV3DriversOptions,
): DefaultV3DriverSet {
  const sharedDataDir = options?.dataDir?.trim();
  if (!sharedDataDir) {
    throw Object.assign(
      new Error('registerDefaultV3Drivers requires an explicit non-empty options.dataDir (never defaults to os.tmpdir()).'),
      { code: 'DATA_DIR_REQUIRED' },
    );
  }

  const regOpts: RegisterDriverOptions = options.replace !== undefined ? { replace: options.replace } : {};
  const register = (driver: Parameters<ProviderRegistry['register']>[0]): RuntimeDriverKey =>
    'registerDriver' in registryOrFacade
      ? registryOrFacade.registerDriver(driver, regOpts)
      : registryOrFacade.register(driver, regOpts);

  const claude = new ClaudeV3Driver({
    ...options.claude,
    policyContextProvider: (spec) => {
      const base = defaultClaudePolicyContext(spec);
      if (options.claude?.transcriptRestoreProvider) delete (base as { transcriptRestore?: unknown }).transcriptRestore;
      if (options.claude?.onBackgroundShellHandoff) delete (base as { onBackgroundShellHandoff?: unknown }).onBackgroundShellHandoff;
      return {
        ...base,
        ...(options.claude?.policyContextProvider?.(spec) ?? {}),
      };
    },
    transcriptRestoreProvider: (spec) => options.claude?.transcriptRestoreProvider?.(spec) ?? spec.transcriptRestore,
    ...(options.claude?.onBackgroundShellHandoff
      ? { onBackgroundShellHandoff: options.claude.onBackgroundShellHandoff }
      : {}),
  });
  const codex = new CodexV3Driver({
    ...(options.providerBroker ? { providerBroker: options.providerBroker } : {}),
    ...options.codex,
    mcpLeftOutProvider: (spec) => options.codex?.mcpLeftOutProvider?.(spec) ?? spec.mcpLeftOut ?? [],
    toolBridgeProvider: (spec) => options.codex?.toolBridgeProvider?.(spec) ?? (spec.toolBridge
      ? {
          ...(spec.toolBridge.name ? { name: spec.toolBridge.name } : {}),
          command: spec.toolBridge.command,
          args: [...spec.toolBridge.args],
          ...(spec.toolBridge.env ? { env: { ...spec.toolBridge.env } } : {}),
        }
      : undefined),
    protectedRootsProvider: (spec) => options.codex?.protectedRootsProvider?.(spec) ?? spec.protectedRoots ?? [],
    mcpReadToolsProvider: (spec) => options.codex?.mcpReadToolsProvider?.(spec) ?? spec.mcpReadTools ?? {},
  });
  const agyPerTurnOpts: AntigravityPerTurnDriverOptions = {
    ...(options.providerBroker ? { providerBroker: options.providerBroker } : {}),
    ...options.antigravityPerTurn,
    resolveVaultWrite: (spec) =>
      options.antigravityPerTurn?.resolveVaultWrite?.(spec)
      ?? (spec.vaultWrite
        ? {
            path: spec.vaultWrite.path,
            ...(spec.vaultWrite.writer !== undefined ? { writer: spec.vaultWrite.writer } : {}),
          }
        : undefined),
  };
  const antigravity = options.antigravityMode === 'per-turn'
    ? new AntigravityPerTurnDriver(agyPerTurnOpts)
    : new AcpDriver({
      dialect: 'antigravity',
      dataDir: sharedDataDir,
      ...(options.providerBroker ? { providerBroker: options.providerBroker } : {}),
      ...options.antigravity,
      antigravityPerTurn: agyPerTurnOpts,
      resolveSessionPolicy: composeAcpPolicy(options.antigravity?.resolveSessionPolicy),
    });
  const grok = new AcpDriver({
    dialect: 'grok',
    dataDir: sharedDataDir,
    ...(options.providerBroker ? { providerBroker: options.providerBroker } : {}),
    ...options.grok,
    resolveSessionPolicy: composeAcpPolicy(options.grok?.resolveSessionPolicy),
  });
  const opencode = new AcpDriver({
    dialect: 'opencode',
    dataDir: sharedDataDir,
    ...(options.providerBroker ? { providerBroker: options.providerBroker } : {}),
    ...options.opencode,
    resolveSessionPolicy: composeAcpPolicy(options.opencode?.resolveSessionPolicy),
  });
  const localStrata = new LocalStrataDriver({
    url: options.localStrata?.url ?? DEFAULT_STRATA_LOOPBACK_URL,
    dataDir: options.localStrata?.dataDir ?? sharedDataDir,
    ...options.localStrata,
    resolveRuntimeMcp: (spec) => options.localStrata?.resolveRuntimeMcp?.(spec) ?? defaultStrataRuntimeMcp(spec),
    resolveVaultWrite: (spec) => options.localStrata?.resolveVaultWrite?.(spec) ?? (spec.vaultWrite as RuntimeSpec['vaultWrite'] | undefined),
  });
  const localHermes = new AcpDriver({
    dialect: 'local-hermes',
    dataDir: sharedDataDir,
    ...(options.providerBroker ? { providerBroker: options.providerBroker } : {}),
    ...options.localHermes,
    resolveSessionPolicy: composeAcpPolicy(options.localHermes?.resolveSessionPolicy),
  });

  const keys: RuntimeDriverKey[] = [
    register(claude),
    register(codex),
    register(antigravity),
    register(grok),
    register(opencode),
    register(localStrata),
    register(localHermes),
  ];

  return {
    keys,
    drivers: { claude, codex, antigravity, grok, opencode, localStrata, localHermes },
  };
}
