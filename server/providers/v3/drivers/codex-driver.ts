import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ManagedConfig, OwnedProcessIdentity, RuntimeDecision, RuntimeQuestion } from '../../../../shared/unified.js';
import { codexRunsTrusted, editingTools, effectiveAccess, effectiveNetwork, runsTrusted } from '../../../../shared/access.js';
import { CODEX_JS_SERVER, CODEX_JS_TOOLS, codexGrantFeatures } from '../../../../shared/tools.js';
import { prepareConfinedTools, verifyCodexModel, verifyConfinedFeatures, verifyConfinedInventories, type CodexSetupReader } from './codex-tools.js';
import type { RuntimeSpec } from '../../../agents/managed/contract.js';
import {
  CODEX_FULL_ACCESS as V1_CODEX_FULL_ACCESS,
  HOST_TOOL_PREFIX as V1_HOST_TOOL_PREFIX,
  STANDARD_READ_PROFILE as V1_STANDARD_READ_PROFILE,
  SUBAGENT_RECORDS as V1_SUBAGENT_RECORDS,
  canonicalGrant,
  codexQuiet as v1CodexQuiet,
  confinedGrant,
} from '../../../agents/managed/codex.js';
import {
  probeRestricted,
  RESTRICTED_PROFILE,
  restrictedInstructions,
  restrictedReads,
  STANDARD_WRITE_PROFILE,
  standardWriteLaunchArgs,
  standardWriteProfile,
  verifyRestrictedConfig,
  verifyStandardWriteConfig,
  type RestrictedPlan,
  type RestrictedProbe,
  type StandardWritePlan,
} from '../../../agents/managed/codex-access.js';
import { GIT_TOOLS, gitBrokerEnvironment, hostGit, isGitTool, runGitTool } from '../../../agents/managed/git-broker.js';
import { detectNodeToolchain, NODE_SANDBOX_OPTIONS, type NodeToolchain } from '../../../agents/managed/codex-toolchain.js';
import { codexBinaryIdentity, requireCodexAttachments } from '../../../agents/managed/codex-contract.js';
import { codexCommandEscalation, codexEscalationAnswer, codexFileEdits, codexFileEscalation, type CodexFileEdit } from '../../../agents/managed/codex-escalation.js';
import { startAttachedCodexThread } from '../../../agents/managed/codex-thread.js';
import {
  ELICITATION_METHOD,
  elicitationAnswer,
  elicitationRefusal,
  planElicitation,
  type ElicitationPlan,
} from '../../../agents/managed/codex-elicitation.js';
import { contextBridgeEnvironment } from '../../../agents/managed/runtime-environment.js';
import { verifiedContextServer, verifyCodexAccount, type CodexAuthRoute } from '../../../agents/managed/codex-policy.js';
import { codexSignal } from '../../../agents/managed/limit-signals.js';
import { nestedProtectedRoots } from '../../../agents/managed/path-policy.js';
import { boundText, boundValue } from '../../../agents/managed/record-text.js';
import { coded } from '../../../lib/http.js';
import type { ResolvedBinary } from '../../common.js';
import {
  assertSessionVisibility,
  narrowCapabilities,
  type CancelTurnResult,
  type ConfinementMode,
  type ProviderCapabilities,
  type ProviderControlRequest,
  type ProviderControlResponse,
  type ProviderDriver,
  type ProviderHostToolResult,
  type ProviderSession,
  type ProviderToolPicture,
  type ProviderTurnInput,
  type ProviderTurnResult,
  type ProviderTurnSink,
  type SessionOpenSpec,
  type WarmSlotHandle,
} from '../contract.js';
import { assertControlScope } from '../contract.js';
import { CardAndApprovalManager, IdentityRules, type TurnSourceOrigin } from '../core.js';
import type { ProviderBrokerOptions } from './provider-broker.js';
import {
  buildCodexPoolEnvironment,
  CodexRpcError,
  CodexServerPool,
  computeCodexPoolKey,
  hashCanonicalConfig,
  hashCanonicalList,
  type CodexPoolDiagnosticEvent,
  type CodexPoolKeyFields,
  type CodexPoolLease,
  type CodexSchemaValidator,
  type CodexTransportFactory,
  type PooledCodexServer,
} from './codex-pool.js';

export const CODEX_HOST_TOOL_PREFIX = V1_HOST_TOOL_PREFIX;
export const CODEX_TOOL_BRIDGE_NAME = 'agentic_os_tools';
export const CODEX_STANDARD_READ_PROFILE = V1_STANDARD_READ_PROFILE;
export const CODEX_SUBAGENT_RECORDS_CAP = V1_SUBAGENT_RECORDS;
export const CODEX_DISCOVERY_FRESH_MS = 10 * 60_000;
export const CODEX_DISCOVERY_SERVE_MS = 60 * 60_000;

export const CODEX_FULL_ACCESS = V1_CODEX_FULL_ACCESS;

/** Fix X1: Benign streaming outputDelta notifications left out quietly without diagnostic spam (reuses v1 `codexQuiet`). */
export const codexQuiet = v1CodexQuiet;

/** Bounds tool-call arguments to 400 chars per string (Fix X1). */
export function codexHostRecord(args: unknown): Record<string, unknown> | undefined {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined;
  const kept = boundValue(args, 400, 16, 2) as Record<string, unknown>;
  return Object.keys(kept).length ? kept : undefined;
}

/** Bounds tool output text to 2,000 chars (Fix X1). */
export function codexHostOutput(text: unknown): { readonly text: string; readonly cut?: true } {
  if (typeof text !== 'string' || !text.trim()) return { text: '' };
  const b = boundText(text, 2000);
  return { text: b.text, ...(b.cut ? { cut: true as const } : {}) };
}

/** Fix X8: Maps tool-returned pictures into Codex `inputImage` data-URL content items. */
export function codexPictureItems(pictures: readonly ProviderToolPicture[] | undefined): Array<{ readonly type: 'inputImage'; readonly imageUrl: string }> {
  if (!pictures?.length) return [];
  return pictures.slice(0, 4).map((pic) => ({
    type: 'inputImage' as const,
    imageUrl: `data:${pic.mimeType};base64,${pic.data}`,
  }));
}

export interface CodexToolBridgeSpec {
  readonly name?: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

export interface CodexHostToolSpec {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: Record<string, unknown>;
}

/** The host tool specs a turn's metadata carries (`{ name, description, parameters }`, set by the service), as Codex specs. */
export function codexHostToolSpecsOf(metadata: Readonly<Record<string, unknown>> | undefined): CodexHostToolSpec[] {
  const raw = metadata?.hostToolSpecs;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((s) => {
    const o = s as { name?: unknown; description?: unknown; parameters?: unknown } | null;
    if (!o || typeof o.name !== 'string' || typeof o.description !== 'string' || !o.parameters || typeof o.parameters !== 'object' || Array.isArray(o.parameters)) return [];
    return [{ name: o.name, description: o.description, inputSchema: { ...(o.parameters as Record<string, unknown>), type: 'object' } }];
  });
}

function mcpRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// A global MCP status listing starts every configured server. When there is nothing to grant, read the
// configured names without launching them and check the actual scoped list on the target thread.
function needsGlobalMcpInventory(config: ManagedConfig): boolean {
  return !!(config.mcp?.length || config.mcpRead?.length || codexGrantFeatures(config.grants).includes('plugins'));
}

function unconfirmedMcp(): never {
  throw coded('Codex could not confirm the complete MCP tool list. Check the configured servers and try again. No message sent.', 'FORBIDDEN');
}

function validMcpName(name: unknown): name is string {
  return typeof name === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(name);
}

// A missing page or an unparseable entry could hide an enabled server. Never turn either into an empty list.
function codexMcpInventory(response: unknown) {
  if (!mcpRecord(response) || !Array.isArray(response.data) || response.nextCursor != null && response.nextCursor !== '') unconfirmedMcp();
  const names = new Set<string>();
  return response.data.map((entry: unknown) => {
    if (!mcpRecord(entry) || !validMcpName(entry.name) || names.has(entry.name)) unconfirmedMcp();
    names.add(entry.name);
    if (entry.runtimeStatus != null && typeof entry.runtimeStatus !== 'string') unconfirmedMcp();
    if (entry.tools != null && !mcpRecord(entry.tools)) unconfirmedMcp();
    return { name: entry.name, runtimeStatus: entry.runtimeStatus ?? undefined, tools: entry.tools ?? undefined, contextReader: verifiedContextServer(entry) };
  });
}

export interface CodexDiscoverySnapshot {
  readonly at: number;
  readonly mcpServers: ReadonlyArray<{ readonly name: string; readonly pluginOwned?: boolean; readonly runtimeStatus?: string }>;
  readonly configuredServers: readonly string[];
}

export interface CodexLiveDriverConfig {
  readonly gitBinary?: string;
  readonly binary?: ResolvedBinary;
  readonly route?: CodexAuthRoute;
}

export interface CodexDriverOptions {
  readonly binary?: ResolvedBinary;
  readonly binaryId?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly route?: CodexAuthRoute;
  /** Optional dynamic config reader invoked on each session/turn so config.json route/binary changes apply without restarting. */
  readonly resolveConfig?: () => CodexLiveDriverConfig;
  /** Optional async config reader awaited before spawning/pooling so cold binary caches warm off the service thread. */
  readonly resolveConfigAsync?: () => Promise<CodexLiveDriverConfig>;
  readonly defaultModel?: string;
  readonly modelProvider?: string;
  readonly serviceTier?: string;
  readonly pool?: CodexServerPool;
  readonly transportFactory?: CodexTransportFactory;
  readonly schemaValidator?: CodexSchemaValidator;
  readonly identityRules?: IdentityRules;
  readonly cards?: CardAndApprovalManager;
  readonly confinedSetup?: CodexSetupReader;
  readonly nodeToolchain?: typeof detectNodeToolchain;
  readonly restrictedProbeRunner?: (toolchain?: NodeToolchain) => Promise<RestrictedProbe>;
  readonly mcpLeftOutProvider?: (spec: SessionOpenSpec) => readonly string[];
  readonly toolBridgeProvider?: (spec: SessionOpenSpec) => CodexToolBridgeSpec | undefined;
  readonly hostToolSpecsProvider?: (names: readonly string[]) => readonly CodexHostToolSpec[];
  readonly readOnlySubfoldersProvider?: (spec: SessionOpenSpec) => readonly string[];
  readonly protectedRootsProvider?: (spec: SessionOpenSpec) => readonly string[];
  readonly mcpReadToolsProvider?: (spec: SessionOpenSpec) => Readonly<Record<string, readonly string[]>>;
  readonly closeInterruptTimeoutMs?: number;
  /** Bounded grace window before force-ending & evicting a pooled server held by an unconfirmed closing turn (default 15_000 ms). */
  readonly unconfirmedLeaseTimeoutMs?: number;
  /** Initial retry delay after a failed forced termination (`unconfirmed_lease_force_failed`, default 5_000 ms). */
  readonly unconfirmedLeaseRetryMs?: number;
  /** Maximum backoff retry delay after a failed forced termination (default 30_000 ms). */
  readonly unconfirmedLeaseMaxRetryMs?: number;
  /** Optional pool diagnostic observer (receives `unconfirmed_lease_draining` / `unconfirmed_lease_evicted` / `unconfirmed_lease_force_failed`). */
  readonly onPoolDiagnostic?: (event: CodexPoolDiagnosticEvent) => void;
  /** Opt-in Rust Win32 broker options (`LATTICE_NATIVE_PROVIDER_BROKER`, OFF by default in both v1 and v2). */
  readonly providerBroker?: ProviderBrokerOptions;
}

export type CodexExtraInputs = {
  readonly context?: RuntimeSpec['context'];
  readonly images?: readonly string[];
  readonly defaultEffort?: RuntimeSpec['defaultEffort'];
  readonly userSkills?: RuntimeSpec['userSkills'];
  readonly stagedSkills?: readonly string[];
  readonly attachmentImagesLeft?: ReadonlyArray<{ readonly name: string; readonly bytes: number; readonly reason: 'size' | 'count' }>;
  readonly vaultWrite?: { readonly path: string; readonly writer?: unknown };
};
type ExtendedCodexOpenSpec = SessionOpenSpec & CodexExtraInputs;
type ExtendedCodexTurnInput = ProviderTurnInput & CodexExtraInputs;

function unsupportedCodexCapability(capability: 'fork' | 'rewind' | 'compact', detail: string): Error {
  return Object.assign(
    new Error(`Codex V3 driver does not support '${capability}': ${detail}`),
    { code: 'UNSUPPORTED_CAPABILITY', capability, provider: 'codex' },
  );
}

export function codexConfigForSession(spec: SessionOpenSpec, defaultModel?: string): ManagedConfig {
  const base = spec.config;
  const access = spec.confinement === 'project-restricted' ? 'restricted' : 'standard';
  const approvals = spec.confinement === 'trusted' ? 'trusted' : base?.approvals ?? 'scoped';
  const policy = spec.confinement === 'read-only'
    ? 'review'
    : base?.policy ?? (spec.confinement === 'trusted' ? 'workspace' : 'workspace');
  return {
    ...(base ?? { model: defaultModel ?? '', policy, trustRuntime: false }),
    trustRuntime: base?.trustRuntime ?? false,
    policy,
    access,
    approvals,
  };
}

export function codexTrustedSession(spec: SessionOpenSpec, config: ManagedConfig): boolean {
  return spec.confinement === 'trusted' || codexRunsTrusted(config) || runsTrusted('codex', config);
}

/** Extracts the writable vault folder exactly as v1 `server/agents/managed/codex.ts:463` does. */
export function codexVaultWriteDir(
  spec: SessionOpenSpec,
  config: ManagedConfig,
  turnVaultWrite?: { readonly path: string },
): string | undefined {
  const grant = turnVaultWrite ?? (spec as ExtendedCodexOpenSpec).vaultWrite;
  return grant?.path && editingTools('codex', config) ? grant.path : undefined;
}

function dedupeRoots(roots: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of roots) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function sameVaultRoot(a: string, b: string): boolean {
  const norm = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  if (norm(a) === norm(b)) return true;
  try {
    return norm(fs.realpathSync.native(a)) === norm(fs.realpathSync.native(b));
  } catch {
    return false;
  }
}

/** Resolve once for the launch, thread and pool. Codex cannot turn a destination list into a network boundary. */
function codexNetworkOn(spec: SessionOpenSpec, config: ManagedConfig): boolean {
  const mode = effectiveNetwork(config), grant = spec.networkGrant;
  return mode === 'on' || (mode === 'ask' && grant?.granted === true && !grant.destinationOnly
    && !!grant.operationId && !!grant.grantId);
}

export function buildCodexPoolKeyFields(
  spec: SessionOpenSpec,
  config: ManagedConfig,
  opts: {
    readonly binaryId: string;
    readonly serviceTier: string;
    readonly mcpLeftOut: readonly string[];
    readonly protectedRoots?: readonly string[];
    readonly readOnlySubfolders?: readonly string[];
    readonly vaultWriteRoot?: string;
    readonly toolBridge?: CodexToolBridgeSpec;
    readonly envFingerprint?: Readonly<Record<string, string | undefined>>;
    readonly launchArgs?: readonly string[];
  },
): CodexPoolKeyFields {
  const trusted = codexTrustedSession(spec, config);
  const restricted = spec.confinement === 'project-restricted' || effectiveAccess('codex', config) === 'restricted';
  const netOn = codexNetworkOn(spec, config);
  const write = editingTools('codex', config);
  const vaultWriteRoot = opts.vaultWriteRoot ?? codexVaultWriteDir(spec, config);

  const sandbox = restricted
    ? `mxc:${RESTRICTED_PROFILE}:${write ? 'write' : 'read'}`
    : trusted
      ? CODEX_FULL_ACCESS.sandbox
      : !write && netOn
        ? `profile:${CODEX_STANDARD_READ_PROFILE}`
        : write
          ? 'workspace-write'
          : 'read-only';

  const approvalPolicy = trusted ? CODEX_FULL_ACCESS.approvalPolicy : 'on-request';

  const allowedRoots = [
    spec.cwd,
    ...(spec.allowedRoots ?? []),
    ...(config.locations ?? []).map((l) => `${l.write ? 'w:' : 'r:'}${l.path}`),
    ...(spec.attachmentRoots ?? []).map((p) => `a:${p}`),
    ...(vaultWriteRoot ? [`vw:${vaultWriteRoot}`] : []),
  ];

  const mcpSnapshot = {
    mcp: [...(config.mcp ?? [])].sort(),
    mcpRead: [...(config.mcpRead ?? [])].sort(),
    leftOut: [...opts.mcpLeftOut].sort(),
    grants: [...(config.grants ?? [])].sort(),
  };

  const toolsSnapshot = {
    tools: [...(config.tools ?? [])].sort(),
    hostTools: [...(spec.hostTools ?? [])].sort(),
    grants: [...(config.grants ?? [])].sort(),
  };

  const toolBridgeSnapshot = opts.toolBridge
    ? {
      name: opts.toolBridge.name ?? CODEX_TOOL_BRIDGE_NAME,
      command: opts.toolBridge.command,
      args: [...opts.toolBridge.args],
      envKeys: Object.keys(opts.toolBridge.env ?? {}).sort(),
    }
    : null;

  return {
    binaryId: opts.binaryId,
    confinementMode: spec.confinement,
    policy: config.policy,
    sandbox,
    approvalPolicy,
    network: netOn ? 'on' : 'off',
    cwd: spec.cwd,
    allowedRootsHash: hashCanonicalList(allowedRoots),
    protectedRootsHash: hashCanonicalList(opts.protectedRoots ?? spec.protectedRoots),
    readOnlySubfoldersHash: hashCanonicalList(opts.readOnlySubfolders),
    ...(vaultWriteRoot ? { vaultWriteRoot } : {}),
    toolsHash: hashCanonicalConfig(toolsSnapshot),
    toolBridgeHash: hashCanonicalConfig(toolBridgeSnapshot),
    mcpConfigHash: hashCanonicalConfig(mcpSnapshot),
    // Plain metadata/pool-key field ONLY (Rule 3 / Requirement #6): never sets CODEX_HOME.
    accountIdentity: spec.accountIdentity ?? '',
    model: config.model,
    serviceTier: opts.serviceTier,
    envHash: hashCanonicalConfig(opts.envFingerprint ?? null),
    launchArgsHash: hashCanonicalConfig(opts.launchArgs ?? []),
  };
}

type CheckRestricted = (live: CodexLiveDriverConfig, node?: NodeToolchain) => Promise<RestrictedProbe>;

interface PreparedCodexPoolLaunch {
  readonly liveCfg: CodexLiveDriverConfig;
  readonly gitEnv?: NodeJS.ProcessEnv;
  readonly tools?: Awaited<ReturnType<typeof prepareConfinedTools>>;
  readonly fields: CodexPoolKeyFields;
  readonly launchArgs: readonly string[];
  readonly restrictedPlan?: RestrictedPlan;
  readonly standardWritePlan?: StandardWritePlan;
  readonly mcpLeftOut: readonly string[];
  readonly vaultWriteDir?: string;
}

async function resolveLiveCodexConfigAsync(
  opts: Pick<CodexDriverOptions, 'resolveConfigAsync' | 'resolveConfig' | 'binary' | 'route'>,
): Promise<CodexLiveDriverConfig> {
  if (opts.resolveConfigAsync) {
    return opts.resolveConfigAsync();
  }
  if (opts.resolveConfig) {
    return opts.resolveConfig();
  }
  return { binary: opts.binary, route: opts.route };
}

async function prepareCodexPoolLaunch(
  spec: SessionOpenSpec,
  config: ManagedConfig,
  driverOpts: CodexDriverOptions,
  requireRestrictedProbe: CheckRestricted,
  turnVaultWrite?: { readonly path: string },
  preResolvedLiveConfig?: CodexLiveDriverConfig,
): Promise<PreparedCodexPoolLaunch> {
  const trusted = codexTrustedSession(spec, config);
  const restricted = spec.confinement === 'project-restricted' || effectiveAccess('codex', config) === 'restricted';
  const netOn = codexNetworkOn(spec, config);
  const mcpLeftOut = driverOpts.mcpLeftOutProvider?.(spec) ?? [];
  const vaultDir = codexVaultWriteDir(spec, config, turnVaultWrite);
  const protectedRoots = [...new Set([
    ...(spec.protectedRoots ?? []),
    ...(driverOpts.protectedRootsProvider?.(spec) ?? []),
  ])];
  // Match v1 `codex.ts:466`: the granted vault folder is excluded from protected deny/read-only overrides so Codex can write notes there.
  const writeProtected = vaultDir ? protectedRoots.filter((p) => !sameVaultRoot(p, vaultDir)) : protectedRoots;
  const nestedProtected = nestedProtectedRoots(spec.cwd, writeProtected);
  const readOnlySubfolders = [...new Set([
    ...nestedProtected,
    ...(driverOpts.readOnlySubfoldersProvider?.(spec) ?? []),
  ])];
  const toolBridge = driverOpts.toolBridgeProvider?.(spec);
  const writeTo = config.policy === 'workspace'
    ? dedupeRoots([...(config.locations ?? []).filter((l) => l.write).map((l) => l.path), ...(vaultDir ? [vaultDir] : [])])
    : [];

  const liveCfg = preResolvedLiveConfig ?? await resolveLiveCodexConfigAsync(driverOpts);
  const sanitizedEnv = buildCodexPoolEnvironment(driverOpts.env, liveCfg.route, liveCfg.binary?.path);
  let gitEnv: NodeJS.ProcessEnv | undefined;
  let restrictedPlan: RestrictedPlan | undefined;
  let standardWritePlan: StandardWritePlan | undefined;
  const launchArgs: string[] = [];

  if (restricted) {
    // Fix X10: Project Restricted requires passing AppContainer (mxc) self-test before starting pool.
    const node = config.tools?.includes('node')
      ? await (driverOpts.nodeToolchain ?? detectNodeToolchain)(sanitizedEnv, protectedRoots) : undefined;
    if (node && !node.available) throw coded(`Node.js is unavailable for this project. ${node.reason ?? 'Check the installation in Setup.'} No message sent.`, 'UNSUPPORTED');
    if (config.tools?.includes('git')) {
      gitEnv = gitBrokerEnvironment(sanitizedEnv, driverOpts.env, liveCfg.gitBinary);
      if (!hostGit(gitEnv)) throw coded('Check the Git installation selected in Setup. No message sent.', 'UNSUPPORTED');
    }
    const probe = await requireRestrictedProbe(liveCfg, node);
    if (!probe.ok) {
      throw Object.assign(
        new Error(`Project Restricted is not available for Codex on this PC: ${probe.detail}`),
        { code: 'UNSUPPORTED' },
      );
    }
    if (netOn && !probe.network?.ok) {
      throw coded('Network access has not passed the Project Restricted check on this PC. Retry the check or turn network off. No message sent.', 'UNSUPPORTED');
    }
    if (node && (!probe.toolchain?.ok || probe.toolchain.dir.toLowerCase() !== node.dir.toLowerCase()
      || (node.version && probe.toolchain.version && node.version !== probe.toolchain.version))) {
      throw coded('This Node.js toolchain has not passed the Project Restricted check on this PC. Retry the check in Setup. No message sent.', 'UNSUPPORTED');
    }
    const write = config.policy === 'workspace';
    restrictedPlan = {
      write,
      read: [...(node ? [node.dir] : []), ...restrictedReads(config, spec.attachmentRoots)],
      node: !!node, ...(node ? { toolchain: node } : {}),
      git: !!gitEnv,
      network: netOn,
      writeTo,
      deny: [...new Set([...writeProtected, ...nestedProtected])],
      ...(spec.attachmentRoots?.length ? { attachments: [...spec.attachmentRoots] } : {}),
    };
  } else if (!trusted && config.policy === 'workspace') {
    if (readOnlySubfolders.length > 0) {
      standardWritePlan = {
        readOnly: readOnlySubfolders,
        writeTo,
        network: netOn,
      };
      launchArgs.push(...standardWriteLaunchArgs(standardWritePlan));
    }
  }

  for (const deadServer of mcpLeftOut) {
    launchArgs.push('-c', `mcp_servers.${deadServer}.enabled=false`);
  }

  const tools = trusted ? undefined : await prepareConfinedTools(spec.cwd, config, liveCfg, driverOpts, restrictedPlan, netOn, mcpLeftOut);
  if (tools) launchArgs.push(...tools.launchArgs);
  const binaryId = driverOpts.binaryId
    ?? (liveCfg.binary ? codexBinaryIdentity(liveCfg.binary) : 'codex-default');
  const envFingerprint: Record<string, string | undefined> = {
    routeAccount: liveCfg.route?.account ?? 'default',
    routeProvider: liveCfg.route?.modelProvider ?? driverOpts.modelProvider ?? 'openai',
    hasOpenAiKey: sanitizedEnv.OPENAI_API_KEY ? '1' : '0',
    codexHome: sanitizedEnv.CODEX_HOME,
    path: sanitizedEnv.PATH,
  };

  const fields = buildCodexPoolKeyFields(spec, config, {
    binaryId,
    serviceTier: driverOpts.serviceTier ?? 'default',
    mcpLeftOut,
    protectedRoots,
    readOnlySubfolders,
    ...(vaultDir ? { vaultWriteRoot: vaultDir } : {}),
    toolBridge,
    envFingerprint,
    launchArgs,
  });

  return { fields, launchArgs, liveCfg, tools, gitEnv, restrictedPlan, standardWritePlan, mcpLeftOut, ...(vaultDir ? { vaultWriteDir: vaultDir } : {}) };
}

interface PendingCodexControl {
  readonly kind: 'approval' | 'question' | 'elicitation';
  readonly elicitationPlan?: Extract<ElicitationPlan, { kind: 'ask' }>;
  readonly resolve: (response: ProviderControlResponse) => Promise<void>;
}

/** The counts of a Codex TokenUsageBreakdown the app keeps. */
const CODEX_TOKEN_KEYS = ['inputTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'outputTokens', 'totalTokens'] as const;
const tokenCount = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

interface ActiveCodexTurn {
  readonly input: ProviderTurnInput;
  readonly sink: ProviderTurnSink;
  readonly turnSource: TurnSourceOrigin;
  readonly allowedHostTools: ReadonlySet<string>;
  permittedMcp?: ReadonlySet<string>;
  gitEnv?: NodeJS.ProcessEnv;
  submitted: boolean;
  interruptRequested?: string;
  interruptSent?: boolean;
  interruptDeadline?: NodeJS.Timeout;
  earlyEnds?: Map<string, { method: string; params: unknown }>;
  turnId?: string;
  accumulatedText: string;
  readonly messageText: Map<string, string>;
  /** The files each file-change item named, for its approval card (codex-escalation.ts). */
  readonly fileItems: Map<string, readonly CodexFileEdit[]>;
  subagentRecords: number;
  /** What the thread's running token total held before this turn's first call. */
  usageBefore?: Record<string, number>;
  lastError?: { readonly message?: string; readonly codexErrorInfo?: unknown };
  settled: boolean;
  settledPromise: Promise<void>;
  resolve: (result: ProviderTurnResult) => void;
}

class CodexProviderSession implements ProviderSession {
  readonly sessionId: string;
  readonly provider = 'codex' as const;
  readonly lifecycle = 'pooled' as const;
  readonly visibility: SessionOpenSpec['visibility'];
  /** Plain metadata/pool-key field ONLY (Rule 3 / Requirement #6): never sets CODEX_HOME or switches accounts. */
  readonly accountIdentity?: string;
  readonly capabilities: ProviderCapabilities;

  private _nativeId?: string;
  private _title: string;
  private _poolKey?: string;
  private _poolPid?: number;
  private threadLoadedOnServer?: PooledCodexServer;
  private lease?: CodexPoolLease;
  private unregisterRoute?: () => void;
  private activeTurn?: ActiveCodexTurn;
  private unconfirmedTurn?: ActiveCodexTurn;
  private turnQueue: Promise<unknown> = Promise.resolve();
  private closed = false;
  private readonly pendingControls = new Map<string, PendingCodexControl>();

  constructor(
    private readonly spec: SessionOpenSpec,
    private readonly config: ManagedConfig,
    private readonly pool: CodexServerPool,
    private readonly driverOpts: CodexDriverOptions,
    private readonly identityRules: IdentityRules,
    private readonly cards: CardAndApprovalManager,
    private readonly discoveryCache: Map<string, CodexDiscoverySnapshot>,
    private readonly requireRestrictedProbe: CheckRestricted,
    baseCapabilities: ProviderCapabilities,
    private readonly onClosed: () => void,
  ) {
    this.sessionId = spec.sessionId;
    this.visibility = spec.visibility;
    this.accountIdentity = spec.accountIdentity;
    this._nativeId = spec.nativeId;
    this._title = spec.title ?? '';

    if (spec.nativeId) {
      this.identityRules.seed(spec.sessionId, {
        nativeId: spec.nativeId,
        hostTools: spec.hostTools,
        hadAcknowledgedOrUnknownTurn: true,
      });
    }

    this.capabilities = narrowCapabilities(baseCapabilities, {
      nativeTitleSync: true,
      ephemeralHelperMode: true,
    });
  }

  get nativeId(): string | undefined {
    return this._nativeId;
  }

  get poolKey(): string | undefined {
    return this._poolKey;
  }

  get poolPid(): number | undefined {
    return this._poolPid;
  }

  get title(): string {
    return this._title;
  }

  async dispatchTurn(input: ProviderTurnInput, sink: ProviderTurnSink): Promise<ProviderTurnResult> {
    const run = this.turnQueue.then(() => this.executeTurn(input, sink));
    this.turnQueue = run.catch(() => undefined);
    return run;
  }

  private buildV1RuntimeSpec(): RuntimeSpec {
    const extSpec = this.spec as ExtendedCodexOpenSpec;
    const extInput = this.activeTurn?.input as ExtendedCodexTurnInput | undefined;
    const protectedRoots = [...new Set([
      ...(this.spec.protectedRoots ?? []),
      ...(this.driverOpts.protectedRootsProvider?.(this.spec) ?? []),
    ])];
    // D1: Turn-scoped `context`, `images`, and `attachmentImagesLeft` come strictly from turn input — never fall back to `spec`.
    const effectiveContext = extInput?.context;
    const effectiveImages = extInput?.images;
    const effectiveDefaultEffort = extInput?.defaultEffort ?? extSpec.defaultEffort;
    const effectiveUserSkills = extInput?.userSkills ?? extSpec.userSkills;
    const effectiveAttachmentImagesLeft = extInput?.attachmentImagesLeft;
    const effectiveVaultWrite = extInput?.vaultWrite ?? extSpec.vaultWrite;
    return {
      osId: this.sessionId,
      actionId: this.activeTurn?.input.operationId ?? this.sessionId,
      cwd: this.spec.cwd,
      text: this.activeTurn?.input.text ?? '',
      config: this.config,
      ...(effectiveContext !== undefined ? { context: effectiveContext } : {}),
      ...(effectiveImages?.length ? { images: [...effectiveImages] } : {}),
      ...(effectiveDefaultEffort !== undefined ? { defaultEffort: effectiveDefaultEffort } : {}),
      ...(effectiveUserSkills !== undefined ? { userSkills: effectiveUserSkills } : {}),
      ...(effectiveAttachmentImagesLeft?.length
        ? { attachmentImagesLeft: effectiveAttachmentImagesLeft.map((l) => ({ ...l })) }
        : {}),
      ...(this.spec.vaultRead ? { vaultRead: { path: this.spec.vaultRead.path } } : {}),
      ...(effectiveVaultWrite ? { vaultWrite: effectiveVaultWrite as RuntimeSpec['vaultWrite'] } : {}),
      protectedRoots: protectedRoots.length ? protectedRoots : undefined,
      attachmentRoots: this.spec.attachmentRoots ? [...this.spec.attachmentRoots] : undefined,
    };
  }

  // A pool lease governs reuse of the process. Codex also keeps a writer for
  // each loaded thread, even when a different process needs to resume it.
  private async unloadThread(server: PooledCodexServer): Promise<void> {
    if (this.threadLoadedOnServer !== server) return;
    this.threadLoadedOnServer = undefined;
    const threadId = this._nativeId;
    if (!threadId || this.unconfirmedTurn || server.isClosed() || server.rpc.hasConfirmedExit?.()) return;
    // The acknowledgement only removes the subscription. The native writer
    // can remain busy until thread/closed, including after the reply.
    let done!: () => void;
    const closed = new Promise<void>(resolve => { done = resolve; });
    const offNotice = server.rpc.onNotification((method, params) => {
      if (method === 'thread/closed' && params?.threadId === threadId) done();
    });
    const offExit = server.rpc.onExit(done);
    const timer = setTimeout(done, 2_000);
    timer.unref?.();
    try {
      const ack = await server.rpc.request('thread/unsubscribe', { threadId }, 2_000);
      if (ack?.status === 'unsubscribed') await closed;
    } catch {
      // No forced takeover. A subsequent resume still has to acquire this
      // exact thread and confirm policy before it can send anything.
    } finally {
      clearTimeout(timer);
      offNotice();
      offExit();
    }
  }

  private async releaseLease(): Promise<void> {
    this.unregisterRoute?.();
    this.unregisterRoute = undefined;
    const lease = this.lease;
    this.lease = undefined;
    if (!lease) return;
    try {
      await this.unloadThread(lease.server);
    } finally {
      lease.release();
    }
  }

  private async ensurePoolLease(
    operationId: string,
    turnVaultWrite?: { readonly path: string },
    preResolvedLiveConfig?: CodexLiveDriverConfig,
  ): Promise<{
    readonly server: PooledCodexServer;
    readonly tools?: PreparedCodexPoolLaunch['tools'];
    readonly gitEnv?: NodeJS.ProcessEnv;
    readonly restrictedPlan?: RestrictedPlan;
    readonly standardWritePlan?: StandardWritePlan;
    readonly mcpLeftOut: readonly string[];
    readonly vaultWriteDir?: string;
  }> {
    // An earlier operation (including one restored from a journal) never lends its grant to this turn.
    const prepared = await prepareCodexPoolLaunch(
      this.spec.networkGrant?.operationId === operationId ? this.spec : { ...this.spec, networkGrant: undefined },
      this.config,
      this.driverOpts,
      this.requireRestrictedProbe,
      turnVaultWrite,
      preResolvedLiveConfig,
    );
    const { fields, launchArgs, tools, gitEnv, restrictedPlan, standardWritePlan, mcpLeftOut, vaultWriteDir } = prepared;

    if (
      this.lease
      && !this.lease.isReleased()
      && !this.lease.server.isClosed()
      && !this.lease.server.isDraining()
      && !this.lease.server.hasUnconfirmedLeases()
      && this.lease.server.poolKey === computeCodexPoolKey(fields)
    ) {
      return { server: this.lease.server, tools, gitEnv, restrictedPlan, standardWritePlan, mcpLeftOut, vaultWriteDir };
    }

    if (this.lease) {
      if ((this.activeTurn?.submitted && !this.activeTurn.settled) || this.unconfirmedTurn) {
        throw coded('Codex has not confirmed the end of the previous turn. No message sent.', 'CONFLICT');
      }
      await this.releaseLease();
    }

    const lease = await this.pool.acquire(fields, launchArgs, prepared.liveCfg);
    this.lease = lease;
    this._poolKey = lease.server.poolKey;
    this._poolPid = lease.server.pid;
    return { server: lease.server, tools, gitEnv, restrictedPlan, standardWritePlan, mcpLeftOut, vaultWriteDir };
  }

  private async getDiscovery(server: PooledCodexServer, trusted: boolean): Promise<CodexDiscoverySnapshot> {
    if (trusted && !this.spec.contextServer) {
      return { at: Date.now(), mcpServers: [], configuredServers: [] };
    }
    const cacheKey = `${server.poolKey}|${server.fields.binaryId}`;
    const cached = this.discoveryCache.get(cacheKey);
    const now = Date.now();
    // A new thread override must never merge with a user's server of the same name.
    if (cached && !this.spec.contextServer && now - cached.at < CODEX_DISCOVERY_SERVE_MS) {
      return cached;
    }

    const cfgResp = await server.rpc.request('config/read', { cwd: this.spec.cwd, includeLayers: false }).catch(() => {
      throw coded('Codex could not read the configured MCP server names. No message sent.', 'FORBIDDEN');
    });

    if (!mcpRecord(cfgResp) || !mcpRecord(cfgResp.config)) unconfirmedMcp();
    const configured = cfgResp.config.mcp_servers ?? {};
    if (!mcpRecord(configured)) unconfirmedMcp();
    const configuredServers = Object.keys(configured);
    if (!configuredServers.every(validMcpName)) unconfirmedMcp();
    const inventory = !trusted && needsGlobalMcpInventory(this.config)
      ? codexMcpInventory(await server.rpc.request('mcpServerStatus/list', { limit: 100, detail: 'toolsAndAuthOnly' }).catch(unconfirmedMcp))
      : [];
    const reported = new Map(inventory.map(srv => [srv.name, srv.runtimeStatus]));
    // Include configured servers even while their processes are down or still starting.
    const list = [...new Set([...configuredServers, ...reported.keys()])].map(name => ({
      name, pluginOwned: !configuredServers.includes(name), runtimeStatus: reported.get(name),
    }));

    const snapshot: CodexDiscoverySnapshot = { at: now, mcpServers: list, configuredServers };
    if (!trusted) this.discoveryCache.set(cacheKey, snapshot);
    return snapshot;
  }

  private invalidateDiscovery(server: PooledCodexServer): void {
    this.discoveryCache.delete(`${server.poolKey}|${server.fields.binaryId}`);
  }

  private buildDynamicTools(names: readonly string[], metadata?: Readonly<Record<string, unknown>>): Array<{ readonly type: 'function'; readonly name: string; readonly description: string; readonly inputSchema: Record<string, unknown> }> {
    // Each host tool's own input schema (2026-12-10): from the driver's provider when one is set, otherwise from the
    // specs the service sends with the turn (`metadata.hostToolSpecs`), so Codex sees the real arguments.
    const customSpecs = this.driverOpts.hostToolSpecsProvider?.(names) ?? codexHostToolSpecsOf(metadata);
    const byName = new Map(customSpecs.map((s) => [s.name, s]));
    return names.map((name) => {
      const spec = byName.get(name);
      return {
        // Codex rejects the entire thread when these and the read-only Git
        // tools use different representations in the same request.
        type: 'function',
        name: `${CODEX_HOST_TOOL_PREFIX}${name}`,
        description: spec?.description ?? `Lattice Aspect host tool ${name}`,
        inputSchema: spec?.inputSchema ?? { type: 'object', properties: {}, additionalProperties: true },
      };
    });
  }

  private async executeTurn(input: ProviderTurnInput, sink: ProviderTurnSink): Promise<ProviderTurnResult> {
    if (this.closed) {
      return {
        operationId: input.operationId,
        state: 'failed',
        error: 'Codex session is closed.',
        executionEnded: true,
        resourceState: 'resources_released',
      };
    }

    const turnSource = (input.metadata?.turnSource as TurnSourceOrigin | undefined) ?? 'user';
    const turnVisibility = input.visibility ?? this.visibility;
    assertSessionVisibility(turnVisibility, turnVisibility === 'durable' ? 'user-conversation' : 'helper-run');

    // Filter host tools for Watcher outside-source exclusion.
    const requestedHostTools = [...new Set([...(this.spec.hostTools ?? []), ...(input.hostToolNames ?? [])])]
      .filter((toolName) => this.cards.canOfferInteractiveTool(toolName, turnSource));

    let markSettled!: () => void;
    const settledPromise = new Promise<void>((resolve) => {
      markSettled = resolve;
    });

    const turnState: ActiveCodexTurn = {
      input,
      sink,
      turnSource,
      allowedHostTools: new Set(requestedHostTools),
      submitted: false,
      accumulatedText: '',
      messageText: new Map(),
      fileItems: new Map(),
      subagentRecords: 0,
      settled: false,
      settledPromise,
      resolve: () => undefined,
    };

    const donePromise = new Promise<ProviderTurnResult>((resolve) => {
      turnState.resolve = (result) => {
        if (turnState.settled) return;
        turnState.settled = true;
        if (turnState.submitted && !result.executionEnded && this.threadLoadedOnServer) this.unconfirmedTurn = turnState;
        if (turnState.interruptDeadline) clearTimeout(turnState.interruptDeadline);
        markSettled();
        resolve(result);
      };
    });

    this.activeTurn = turnState;
    const extInput = input as ExtendedCodexTurnInput;
    let endPoolTurn: (() => void) | undefined;

    try {
      const liveCfg: CodexLiveDriverConfig = await resolveLiveCodexConfigAsync(this.driverOpts);
      const { server, tools, gitEnv, restrictedPlan, standardWritePlan, mcpLeftOut, vaultWriteDir } = await this.ensurePoolLease(input.operationId, extInput.vaultWrite, liveCfg);
      if (turnState.settled) return await donePromise;
      endPoolTurn = this.lease?.beginTurn(input.operationId);
      const trusted = codexTrustedSession(this.spec, this.config);
      const restricted = Boolean(restrictedPlan);
      const netOn = server.fields.network === 'on';
      const write = editingTools('codex', this.config);
      const readNet = !restricted && !trusted && netOn && this.config.policy !== 'workspace';
      const permissionProfile = restricted
        ? RESTRICTED_PROFILE
        : standardWritePlan
          ? STANDARD_WRITE_PROFILE
          : readNet
            ? CODEX_STANDARD_READ_PROFILE
            : undefined;

      // Verify Codex account route via v1 `verifyCodexAccount` before thread operations when a route is configured.
      if (liveCfg.route) {
        const account = await server.rpc.request('account/read', { refreshToken: false });
        verifyCodexAccount(account, liveCfg.route);
      }

      const [model] = await Promise.all([
        verifyCodexModel(server.rpc, this.config, Boolean(extInput.images?.length)),
        tools && verifyConfinedInventories(server.rpc, this.spec.cwd, tools),
      ]);
      const discovery = await this.getDiscovery(server, trusted);
      const grantedMcp = tools?.permitted ?? [...(this.config.mcp ?? []), ...(this.config.mcpRead ?? [])];
      const readTools = this.driverOpts.mcpReadToolsProvider?.(this.spec) ?? this.spec.mcpReadTools ?? {};
      const reader = this.spec.contextServer;
      if (reader && (grantedMcp.includes('agentic_context') || mcpLeftOut.includes('agentic_context') ||
        discovery.mcpServers.some(srv => srv.name === 'agentic_context'))) {
        throw coded('The selected context reader conflicts with a configured MCP server named agentic_context. No message sent.', 'FORBIDDEN');
      }

      // Build transient thread config overrides (Fixes X3, X5, X6, X8, X10).
      const mcpServersConfig: Record<string, any> = Object.create(null);
      if (trusted) {
        for (const dead of mcpLeftOut) {
          mcpServersConfig[dead] = { enabled: false };
        }
      } else {
        if (grantedMcp.some(name => !mcpLeftOut.includes(name) && !discovery.mcpServers.some(srv => srv.name === name))) {
          this.invalidateDiscovery(server);
          throw coded('A selected MCP server is missing. Check the agent’s permissions or reconnect the server. No message sent.', 'UNAVAILABLE');
        }
        for (const srv of discovery.mcpServers) {
          if (mcpLeftOut.includes(srv.name)) {
            mcpServersConfig[srv.name] = { enabled: false };
            continue;
          }
          const isGranted = grantedMcp.includes(srv.name);
          // Fix X5: Plugin-owned MCP server disabled below Trusted gets dummy transport so Codex never refuses thread/start.
          if (srv.pluginOwned && !isGranted) {
            mcpServersConfig[srv.name] = { enabled: false, command: 'agentic-os-disabled' };
            continue;
          }
          if (isGranted && srv.name === CODEX_JS_SERVER && (tools?.backend.mcp.includes(srv.name) || this.config.mcp?.includes(srv.name))) {
            mcpServersConfig[srv.name] = { enabled: true, enabled_tools: CODEX_JS_TOOLS, default_tools_approval_mode: 'prompt',
              tools: { js: { approval_mode: 'prompt' }, js_reset: { approval_mode: 'approve' }, turn_ended: { approval_mode: 'approve' } } };
          } else if (isGranted && !(this.config.mcp ?? []).includes(srv.name)) {
            const allowed = readTools[srv.name];
            if (!Array.isArray(allowed) || !allowed.length || allowed.some(tool => typeof tool !== 'string' || !tool.trim())) {
              throw coded('The read-only MCP permission has no confirmed tools. Review the agent’s selected tools. No message sent.', 'FORBIDDEN');
            }
            mcpServersConfig[srv.name] = { enabled: true, enabled_tools: [...allowed] };
          } else {
            mcpServersConfig[srv.name] = { enabled: isGranted };
          }
        }
      }

      // Only this conversation receives the immutable snapshot. Never add it to the shared app-server launch.
      if (reader) {
        mcpServersConfig.agentic_context = {
          command: reader.command, args: [...reader.args], env: contextBridgeEnvironment(reader.env ?? {}), env_vars: [], enabled: true,
        };
      }

      const threadConfig: Record<string, any> = trusted
        ? { web_search: netOn ? 'live' : 'disabled', mcp_servers: mcpServersConfig }
        : {
          ...(restricted || standardWritePlan
            ? {}
            : {
              sandbox_workspace_write: {
                network_access: netOn,
                exclude_tmpdir_env_var: true,
                exclude_slash_tmp: true,
                writable_roots: dedupeRoots([
                  this.spec.cwd,
                  ...(this.config.policy === 'workspace' ? (this.config.locations ?? []).filter((l) => l.write).map((l) => l.path) : []),
                  ...(vaultWriteDir && this.config.policy === 'workspace' ? [vaultWriteDir] : []),
                ]),
              },
            }),
          ...(standardWritePlan
            ? {
              windows: { sandbox: 'unelevated' },
              default_permissions: STANDARD_WRITE_PROFILE,
              permissions: { [STANDARD_WRITE_PROFILE]: standardWriteProfile(standardWritePlan) },
            }
            : {}),
          ...(readNet
            ? {
              default_permissions: CODEX_STANDARD_READ_PROFILE,
              permissions: { [CODEX_STANDARD_READ_PROFILE]: { filesystem: { ':root': 'read' }, network: { enabled: true } } },
            }
            : {}),
          web_search: netOn ? 'live' : 'disabled',
          ...tools!.thread,
          mcp_servers: mcpServersConfig,
        };

      // Fix X8: Check whether a resumed thread needs the stdio toolBridge fallback for host tools missing at thread/start.
      const identityState = this.identityRules.get(this.sessionId);
      const existingHostTools = new Set(identityState.hostTools ?? []);
      const needsToolBridge = Boolean(this._nativeId) && requestedHostTools.some((t) => !existingHostTools.has(t));
      const bridgeSpec = needsToolBridge ? this.driverOpts.toolBridgeProvider?.(this.spec) : undefined;
      if (bridgeSpec) {
        const bridgeName = bridgeSpec.name ?? CODEX_TOOL_BRIDGE_NAME;
        if ((!trusted || bridgeName === 'agentic_context') && Object.hasOwn(mcpServersConfig, bridgeName)) {
          throw coded('A configured MCP server already uses the Lattice Aspect tool bridge name. No message sent.', 'FORBIDDEN');
        }
        threadConfig.mcp_servers[bridgeName] = {
          command: bridgeSpec.command,
          args: [...bridgeSpec.args],
          env: { ...(bridgeSpec.env ?? {}) },
          env_vars: [],
          enabled: true,
          default_tools_approval_mode: 'approve',
        };
      }

      const modelProvider = liveCfg.route?.modelProvider ?? this.driverOpts.modelProvider ?? 'openai';
      // Default native retention can block the same conversation for a minute
      // on a new policy. Apply this only to threads opened here, never globally.
      threadConfig.thread_unload_delay_secs = 0;
      const baseThreadParams: Record<string, any> = {
        ...(this.config.model ? { model: this.config.model } : {}),
        modelProvider,
        cwd: this.spec.cwd,
        approvalPolicy: trusted ? CODEX_FULL_ACCESS.approvalPolicy : 'on-request',
        approvalsReviewer: 'user',
        ...(permissionProfile
          ? { permissions: permissionProfile }
          : { sandbox: trusted ? CODEX_FULL_ACCESS.sandbox : write ? 'workspace-write' : 'read-only' }),
        ...(restrictedPlan ? { developerInstructions: restrictedInstructions(this.spec.cwd, restrictedPlan) } : {}),
        config: threadConfig,
      };

      // One durable conversation keeps its attached Codex id across turns and restarts.
      // Existing bindings (including pre-attachment threads) always resume in place.
      let threadResult: any;
      let startedNewThread = false;

      if (turnState.settled) return await donePromise;
      if (this._nativeId && this.threadLoadedOnServer !== server) {
        try {
          threadResult = await server.rpc.request('thread/resume', {
            ...baseThreadParams,
            threadId: this._nativeId,
            excludeTurns: true,
          });
          if (threadResult?.thread?.id !== this._nativeId) {
            throw Object.assign(
              new Error(`Codex thread/resume returned mismatched threadId '${String(threadResult?.thread?.id)}' (expected '${this._nativeId}').`),
              { code: 'CONFLICT' },
            );
          }
          this.threadLoadedOnServer = server;
        } catch (err) {
          // Fix X2: `releaseEmpty` guard — ONLY abandon & recreate if `no-saved-thread` AND zero acknowledged/unknown turns ever occurred!
          const isNoSavedThread = err instanceof CodexRpcError && err.reason === 'no-saved-thread';
          if (!isNoSavedThread || !this.identityRules.releaseEmpty(this.sessionId, this._nativeId)) {
            this.invalidateDiscovery(server);
            throw err;
          }
          sink.emit({
            kind: 'diagnostic',
            level: 'info',
            text: `Earlier empty Codex thread ${this._nativeId} had no saved rollout and zero committed turns; creating a fresh thread.`,
          });
          this._nativeId = undefined;
          // Remove toolBridge since new thread gets dynamicTools directly.
          if (bridgeSpec) {
            delete threadConfig.mcp_servers[bridgeSpec.name ?? CODEX_TOOL_BRIDGE_NAME];
          }
        }
      }

      if (!this._nativeId) {
        startedNewThread = true;
        const dynamicTools = [...(gitEnv ? GIT_TOOLS : []), ...this.buildDynamicTools(requestedHostTools, input.metadata)];
        if (turnVisibility === 'durable' && liveCfg.binary && !this.driverOpts.schemaValidator) {
          await requireCodexAttachments(liveCfg.binary, server.reportedVersion, buildCodexPoolEnvironment(this.driverOpts.env, liveCfg.route, liveCfg.binary.path));
        }
        this.identityRules.markIdentityPending(this.sessionId);
        try {
          threadResult = turnVisibility === 'ephemeral-helper'
            ? await server.rpc.request('thread/start', { ...baseThreadParams, ...(dynamicTools.length ? { dynamicTools } : {}), ephemeral: true })
            : await startAttachedCodexThread(server.rpc, baseThreadParams, dynamicTools);
        } catch (err) {
          this.identityRules.markIdentityNotCreated(this.sessionId);
          this.invalidateDiscovery(server);
          throw err;
        }

        const newId = threadResult?.thread?.id;
        if (typeof newId !== 'string' || !newId.trim()) {
          this.identityRules.markIdentityNotCreated(this.sessionId);
          throw new Error('Codex thread/start returned no valid thread.id.');
        }

        this._nativeId = newId;
        this.threadLoadedOnServer = server;
        this.identityRules.bindNativeId(this.sessionId, newId, {
          hostTools: requestedHostTools,
          ...(typeof threadResult.thread.parentThreadId === 'string' ? { parentThreadId: threadResult.thread.parentThreadId } : {}),
          ...(typeof threadResult.thread.forkedFromId === 'string' ? { forkedFromId: threadResult.thread.forkedFromId } : {}),
        });
        sink.identified?.(newId, {
          hostTools: requestedHostTools,
          ...(typeof threadResult.thread.parentThreadId === 'string' ? { parentThreadId: threadResult.thread.parentThreadId } : {}),
          ...(typeof threadResult.thread.forkedFromId === 'string' ? { forkedFromId: threadResult.thread.forkedFromId } : {}),
        });
      }

      // Discovery can be cached. The tools actually enabled for this thread must be confirmed before every turn.
      try {
        if (threadResult) {
          if (model && threadResult.model !== this.config.model && threadResult.model !== model.name) {
            throw coded('Codex changed the selected model. No message sent.', 'CONFLICT');
          }
          await this.verifyThreadPolicyReadback(server, threadResult, { trusted, restrictedPlan, standardWritePlan, readNet, netOn, write });
        }
        if (tools) {
          for (const text of await verifyConfinedFeatures(server.rpc, this._nativeId!, tools)) sink.emit({ kind: 'diagnostic', text, level: 'warn' });
        }
        if (!trusted || reader) {
          const scoped = await server.rpc.request('mcpServerStatus/list', {
            threadId: this._nativeId, limit: 100, detail: 'toolsAndAuthOnly',
            ...(trusted ? { serverName: 'agentic_context' } : {}),
          }).catch(unconfirmedMcp);
          const servers = codexMcpInventory(scoped);
          if (reader && !servers.some(srv => srv.contextReader)) {
            throw coded('The selected context MCP tools are unavailable. No message sent.', 'FORBIDDEN');
          }
          for (const srv of servers) {
            if (trusted) continue;
            if (srv.runtimeStatus === 'disabled') continue;
            const grant = mcpServersConfig[srv.name];
            if (grant?.enabled !== true) {
              throw coded('Codex reported an unexpected MCP server for this conversation. No message sent.', 'FORBIDDEN');
            }
            if (grant.enabled_tools && (!srv.tools && srv.runtimeStatus !== 'failed'
              || Object.keys(srv.tools ?? {}).some(tool => !grant.enabled_tools.includes(tool)))) {
              throw coded('Codex could not confirm the selected read-only MCP tools. No message sent.', 'FORBIDDEN');
            }
          }
        }
      } catch (err) {
        await this.unloadThread(server);
        this.invalidateDiscovery(server);
        throw err;
      }

      // Sync the user's title only on the confirmed attachment. A rename failure is non-fatal.
      if (startedNewThread && turnVisibility === 'durable' && this._title.trim()) {
        const cleanTitle = this._title.trim().slice(0, 200);
        try {
          // Only the attachment receives the conversation title.
          await server.rpc.request('thread/name/set', {
            threadId: this._nativeId,
            name: cleanTitle,
          });
          sink.emit({ kind: 'title_synced', title: cleanTitle });
        } catch (nameErr) {
          sink.emit({
            kind: 'diagnostic',
            level: 'warn',
            text: `Non-fatal Codex thread/name/set failure (turn proceeds): ${nameErr instanceof Error ? nameErr.message : String(nameErr)}`,
          });
        }
      }

      // Fix X3: Trusted runs MCP listing concurrently beside the turn (non-blocking!).
      if (trusted && threadResult && !reader) {
        void server.rpc.request('mcpServerStatus/list', { threadId: this._nativeId, limit: 100, detail: 'toolsAndAuthOnly' })
          .catch(() => undefined);
      }

      turnState.permittedMcp = new Set(grantedMcp);
      turnState.gitEnv = gitEnv;
      // Register multiplexed route on the pooled server for this threadId.
      this.ensureThreadRoute(server);

      // D1: Turn-scoped `context` and `images` come strictly from turn input — never fall back to `this.spec` (v1 sends context once).
      const effectiveContext = extInput.context;
      const promptText = [effectiveContext?.text, input.text].filter(Boolean).join('\n\n');
      const directImages = extInput.images ?? [];
      const pictures = [...directImages, ...(model?.acceptsImages === false ? [] : input.attachmentImages ?? []).map((img) => img.path)].slice(0, 4);
      const turnInputItems: Array<Record<string, unknown>> = [{ type: 'text', text: promptText }];
      for (const imgPath of pictures) {
        turnInputItems.push({ type: 'localImage', path: imgPath });
      }

      // A stop during pool startup or thread verification must never write the prompt.
      if (turnState.settled) return await donePromise;
      if (turnState.interruptRequested !== undefined) {
        turnState.resolve({
          operationId: input.operationId, state: 'interrupted', error: turnState.interruptRequested,
          executionEnded: true, resourceState: 'release_pending',
        });
        return await donePromise;
      }
      // Mark submission begun before writing `turn/start`: any timeout or transport error after this point
      // MUST settle as `unknown` (`executionEnded: false`) and NEVER `failed` or resent (B3).
      turnState.submitted = true;
      const turnStartResp = await server.rpc.request(
        'turn/start',
        {
          threadId: this._nativeId,
          input: turnInputItems,
          clientUserMessageId: input.operationId,
          ...(this.config.effort ? { effort: this.config.effort } : {}),
        },
        input.timeoutMs ?? 30_000,
        () => { turnState.submitted = true; },
      );

      const nativeTurnId = typeof turnStartResp?.turn?.id === 'string' ? turnStartResp.turn.id : input.operationId;
      turnState.turnId = nativeTurnId;
      this.identityRules.markTurnCommitted(this.sessionId, 'acknowledged');
      sink.acknowledged?.(nativeTurnId);
      if (!turnState.settled && turnState.interruptRequested !== undefined) {
        const early = turnState.earlyEnds?.get(turnStartResp?.turn?.id);
        turnState.earlyEnds = undefined;
        if (early) this.handleNotification(early.method, early.params, trusted);
        if (!turnState.settled) this.requestInterrupt(turnState, server, this._nativeId, turnStartResp?.turn?.id);
      }

      return await donePromise;
    } catch (error) {
      const errObj = error as Error & { code?: string };
      const msg = errObj instanceof Error ? errObj.message : String(error);
      const isPostWriteUncertain = turnState.submitted && errObj?.code !== 'PROVIDER_REFUSED';
      if (isPostWriteUncertain) {
        this.identityRules.markTurnCommitted(this.sessionId, 'unknown');
      }
      const res: ProviderTurnResult = isPostWriteUncertain
        ? {
          operationId: input.operationId,
          state: 'unknown',
          ...(turnState.turnId ? { nativeTurnId: turnState.turnId } : {}),
          error: msg,
          executionEnded: false,
          resourceState: 'release_unconfirmed',
        }
        : {
          operationId: input.operationId,
          state: 'failed',
          error: msg,
          executionEnded: true,
          resourceState: this.lease ? 'release_pending' : 'release_unconfirmed',
        };
      turnState.resolve(res);
      return res;
    } finally {
      if (this.activeTurn === turnState) {
        this.activeTurn = undefined;
      }
      endPoolTurn?.();
      this.cards.cancelForTurn(input.operationId, 'turn_ended', this.sessionId);
    }
  }

  private async verifyThreadPolicyReadback(
    server: PooledCodexServer,
    result: any,
    opts: {
      readonly trusted: boolean;
      readonly restrictedPlan?: RestrictedPlan;
      readonly standardWritePlan?: StandardWritePlan;
      readonly readNet: boolean;
      readonly netOn: boolean;
      readonly write: boolean;
    },
  ): Promise<void> {
    if (opts.restrictedPlan) {
      if (
        result.activePermissionProfile?.id !== RESTRICTED_PROFILE
        || result.approvalPolicy !== 'on-request'
        || result.approvalsReviewer !== 'user'
      ) {
        throw Object.assign(
          new Error('Codex did not confirm the project-only permission profile with human review; no message sent.'),
          { code: 'FORBIDDEN' },
        );
      }
      const reportedCfg = await server.rpc.request('config/read', { cwd: this.spec.cwd, includeLayers: false });
      const issue = verifyRestrictedConfig(
        reportedCfg,
        opts.restrictedPlan.write,
        opts.restrictedPlan.read,
        Boolean(opts.restrictedPlan.network),
        opts.restrictedPlan.writeTo,
        opts.restrictedPlan.deny,
      ) ?? (opts.restrictedPlan.node && reportedCfg?.config?.shell_environment_policy?.set?.NODE_OPTIONS !== NODE_SANDBOX_OPTIONS
        ? 'Codex did not confirm the Node.js options for this project.' : undefined);
      if (issue) {
        throw Object.assign(new Error(`${issue} No message sent.`), { code: 'FORBIDDEN' });
      }
      return;
    }

    if (opts.trusted) {
      if (
        result.sandbox?.type !== CODEX_FULL_ACCESS.reported
        || result.approvalPolicy !== CODEX_FULL_ACCESS.approvalPolicy
        || result.approvalsReviewer !== 'user'
      ) {
        throw Object.assign(
          new Error('Codex did not confirm full access (dangerFullAccess, approvalPolicy never, approvalsReviewer user); no message sent.'),
          { code: 'FORBIDDEN' },
        );
      }
      return;
    }

    const desiredSandbox = opts.write ? 'workspaceWrite' : 'readOnly';
    if (
      result.sandbox?.type !== desiredSandbox
      || result.approvalPolicy !== 'on-request'
      || result.approvalsReviewer !== 'user'
      || (opts.readNet && result.activePermissionProfile?.id !== CODEX_STANDARD_READ_PROFILE)
    ) {
      throw Object.assign(
        new Error(`Codex did not confirm the requested sandbox (${desiredSandbox}) and human-review policy; no message sent.`),
        { code: 'FORBIDDEN' },
      );
    }

    if (opts.standardWritePlan) {
      const reportedCfg = await server.rpc.request('config/read', { cwd: this.spec.cwd, includeLayers: false });
      if (result.activePermissionProfile?.id !== STANDARD_WRITE_PROFILE || !verifyStandardWriteConfig(reportedCfg, opts.standardWritePlan)) {
        throw Object.assign(
          new Error('Codex did not confirm read-only access to protected folders; no message sent.'),
          { code: 'FORBIDDEN' },
        );
      }
    }
  }

  private ensureThreadRoute(server: PooledCodexServer): void {
    if (!this._nativeId) return;
    this.unregisterRoute?.();
    const threadId = this._nativeId;
    const trusted = codexTrustedSession(this.spec, this.config);

    this.unregisterRoute = server.registerThreadRoute({
      threadId,
      getActiveTurnId: () => this.activeTurn?.turnId,
      onNotification: (method, params) => this.handleNotification(method, params, trusted),
      onServerRequest: (id, method, params) => this.handleServerRequest(server, id, method, params, trusted),
      onTransportExit: (info) => {
        this.threadLoadedOnServer = undefined;
        this.unconfirmedTurn = undefined;
        if (this.activeTurn && !this.activeTurn.settled) {
          this.identityRules.markTurnCommitted(this.sessionId, 'unknown');
          this.activeTurn.resolve({
            operationId: this.activeTurn.input.operationId,
            state: 'unknown',
            nativeTurnId: this.activeTurn.turnId,
            error: info.error ?? `Pooled Codex app-server exited unexpectedly (code=${String(info.code)}, signal=${String(info.signal)}).`,
            executionEnded: false,
            resourceState: 'release_unconfirmed',
          });
        }
      },
    });
  }

  private handleNotification(method: string, params: any, trusted: boolean): void {
    if (this.unconfirmedTurn?.turnId && (method === 'turn/interrupted' || method === 'turn/completed')) {
      const thread = params?.threadId ?? params?.thread?.id;
      if ((!thread || thread === this._nativeId) && (params?.turn?.id ?? params?.turnId) === this.unconfirmedTurn.turnId) {
        this.unconfirmedTurn = undefined;
      }
    }
    const turn = this.activeTurn;
    if (!turn || turn.settled) return;

    // Fix X1: Quietly drop streaming command outputDelta churn.
    if (codexQuiet(method)) return;

    if (method === 'item/agentMessage/delta' && typeof params?.delta === 'string') {
      const itemId = typeof params.itemId === 'string' ? params.itemId : undefined;
      turn.accumulatedText += params.delta;
      turn.messageText.set(itemId ?? '', (turn.messageText.get(itemId ?? '') ?? '') + params.delta);
      turn.sink.emit({ kind: 'text', text: params.delta, delta: true, itemId });
      return;
    }

    if (method === 'item/started' && params?.item) {
      const item = params.item;
      const edits = typeof item.id === 'string' && turn.fileItems.size < 1000 ? codexFileEdits(item) : undefined;
      if (edits) turn.fileItems.set(item.id, edits);
      if (item.type === 'collabAgentToolCall') {
        if (turn.subagentRecords >= CODEX_SUBAGENT_RECORDS_CAP) return;
        turn.subagentRecords += 1;
      }
      if (item.type !== 'agentMessage' && item.type !== 'userMessage') {
        turn.sink.emit({
          kind: 'tool',
          phase: 'call',
          callId: String(item.id ?? randomUUID()),
          tool: String(item.tool ?? item.command ?? item.type ?? 'tool'),
          args: codexHostRecord(item.arguments ?? (item.command ? { command: item.command } : undefined)),
        });
      }
      return;
    }

    if (method === 'item/completed' && params?.item) {
      const item = params.item;
      if (typeof item.id === 'string') turn.fileItems.delete(item.id);
      if (item.type === 'contextCompaction') {
        turn.sink.emit({
          kind: 'compacted',
          at: new Date().toISOString(),
          summary: 'Codex compacted conversation history',
        });
      } else if (item.type === 'agentMessage') {
        // Completion repeats the whole message. Earlier commentary can stream even when
        // the final answer arrives only at completion. Neither is a tool result.
        if (typeof item.text !== 'string' || !item.text) return;
        const itemId = typeof item.id === 'string' ? item.id : undefined;
        const sent = turn.messageText.get(itemId ?? '') ?? '';
        if (!item.text.startsWith(sent) || item.text.length === sent.length) return;
        const text = item.text.slice(sent.length);
        turn.messageText.set(itemId ?? '', item.text);
        turn.accumulatedText += text;
        turn.sink.emit({ kind: 'text', text, itemId, ...(sent ? { delta: true } : {}) });
      } else if (item.type === 'fileChange') {
        const paths = Array.isArray(item.changes) ? item.changes.map((c: any) => String(c?.path ?? '')).filter(Boolean) : [];
        turn.sink.emit({ kind: 'change', summary: `Changed ${paths.length} file(s)`, paths });
      } else if (item.type !== 'userMessage') {
        const out = codexHostOutput(item.aggregatedOutput ?? item.text);
        turn.sink.emit({
          kind: 'tool',
          phase: 'result',
          callId: String(item.id ?? randomUUID()),
          tool: String(item.tool ?? item.command ?? item.type ?? 'tool'),
          success: item.status !== 'failed' && item.status !== 'declined',
          text: out.text,
        });
      }
      return;
    }

    if (method === 'thread/compacted') {
      turn.sink.emit({
        kind: 'compacted',
        at: new Date().toISOString(),
        summary: 'Codex compacted conversation history',
      });
      return;
    }

    if (method === 'turn/plan/updated') {
      turn.sink.emit({
        kind: 'card',
        cardId: `${turn.input.operationId}:plan`,
        cardType: 'plan',
        rev: 1,
        state: 'open',
        title: 'Plan updated',
        body: { plan: params.plan, explanation: params.explanation },
      });
      return;
    }

    if (method === 'model/rerouted') {
      if (trusted) {
        turn.sink.emit({
          kind: 'diagnostic',
          level: 'info',
          text: `Provider substituted model from '${String(params?.fromModel ?? '')}' to '${String(params?.toModel ?? '')}' (accepted under Trusted).`,
        });
      } else {
        // Fail-closed below Trusted on unexpected model reroute.
        this.identityRules.markTurnCommitted(this.sessionId, 'unknown');
        turn.sink.emit({
          kind: 'diagnostic',
          level: 'error',
          text: 'Unexpected model reroute below Trusted; stopping turn for inspection.',
        });
        turn.resolve({
          operationId: turn.input.operationId,
          state: 'unknown',
          nativeTurnId: turn.turnId,
          error: 'Unexpected model reroute; no substitution was authorized.',
          executionEnded: false,
          resourceState: 'release_unconfirmed',
        });
      }
      return;
    }

    if (method === 'mcpServer/startupStatus/updated') {
      turn.sink.emit({
        kind: 'diagnostic',
        level: params?.status === 'failed' ? 'warn' : 'info',
        text: `MCP server ${String(params?.name ?? 'unknown')} status: ${String(params?.status ?? 'unknown')}`,
      });
      return;
    }

    if (method === 'thread/tokenUsage/updated' && params) {
      // Codex sends { tokenUsage: { total, last } }: total runs for the thread, last is the newest call. The turn's own
      // figure is the total less what it held before the turn's first call; the newest report of a turn stands for it all.
      const total = params.tokenUsage?.total, last = params.tokenUsage?.last;
      if (!total || typeof total !== 'object') return;
      turn.usageBefore ??= Object.fromEntries(CODEX_TOKEN_KEYS.map((k) => [k, Math.max(0, tokenCount(total[k]) - tokenCount(last?.[k]))]));
      const used = (k: (typeof CODEX_TOKEN_KEYS)[number]) => (typeof total[k] === 'number' ? Math.max(0, tokenCount(total[k]) - turn.usageBefore![k]!) : undefined);
      turn.sink.emit({
        kind: 'usage',
        inputTokens: used('inputTokens'),
        outputTokens: used('outputTokens'),
        totalTokens: used('totalTokens'),
        cachedTokens: used('cachedInputTokens'),
        cacheWriteTokens: used('cacheWriteInputTokens'),
      });
      return;
    }

    if (method === 'error') {
      if (params?.willRetry !== true) {
        turn.lastError = params?.error;
      }
      turn.sink.emit({ kind: 'diagnostic', level: 'warn', text: String(params?.error?.message ?? 'Codex provider error') });
      return;
    }

    if (turn.interruptRequested !== undefined && (method === 'turn/interrupted' || method === 'turn/completed')) {
      const id = params?.turn?.id ?? params?.turnId;
      const thread = params?.threadId ?? params?.thread?.id;
      if (!turn.submitted || typeof id !== 'string' || !id || (thread && thread !== this._nativeId)) return;
      if (!turn.turnId) {
        // Notifications can beat the turn/start reply. Do not settle from an older
        // turn's notification on this thread before we know the exact native ID.
        turn.earlyEnds ??= new Map();
        if (turn.earlyEnds.size < 4) turn.earlyEnds.set(id, { method, params });
        return;
      }
      if (id !== turn.turnId) return;
    }

    if (method === 'turn/interrupted') {
      const interruptedTurnId = typeof params?.turn?.id === 'string'
        ? params.turn.id
        : typeof params?.turnId === 'string'
          ? params.turnId
          : turn.turnId;
      if (turn.turnId && interruptedTurnId && interruptedTurnId !== turn.turnId) return;
      turn.resolve({
        operationId: turn.input.operationId,
        state: 'interrupted',
        ...(interruptedTurnId ? { nativeTurnId: interruptedTurnId } : {}),
        ...(turn.accumulatedText ? { text: turn.accumulatedText } : {}),
        executionEnded: true,
        resourceState: 'release_pending',
      });
      return;
    }

    if (method === 'turn/completed') {
      const completedTurnId = typeof params?.turn?.id === 'string' ? params.turn.id : turn.turnId;
      if (turn.turnId && completedTurnId && completedTurnId !== turn.turnId) return;
      const status = String(params?.turn?.status ?? 'completed');
      const state: ProviderTurnResult['state'] = status === 'completed'
        ? 'finished'
        : status === 'interrupted'
          ? 'interrupted'
          : 'failed';
      const errMsg = typeof params?.turn?.error?.message === 'string'
        ? params.turn.error.message
        : turn.lastError?.message;
      const signal = state === 'failed' ? codexSignal(params?.turn?.error, turn.lastError) : undefined;
      if (signal) turn.sink.emit({ kind: 'limit_signal', signal });

      turn.resolve({
        operationId: turn.input.operationId,
        state,
        nativeTurnId: completedTurnId,
        ...(turn.accumulatedText ? { text: turn.accumulatedText } : {}),
        ...(errMsg ? { error: errMsg } : {}),
        ...(signal ? { signal } : {}),
        executionEnded: true,
        resourceState: 'release_pending',
      });
    }
  }

  private async handleServerRequest(
    server: PooledCodexServer,
    id: string | number,
    method: string,
    params: any,
    trusted: boolean,
  ): Promise<void> {
    const turn = this.activeTurn;
    if (!turn || turn.settled) {
      await server.rpc.respondError(id, -32003, 'No active turn on this session.');
      return;
    }

    // Dynamic host tool call (`agentic_os_<name>`) -> verify against session/turn grants before invoking (Fix X8 & B2).
    if (method === 'item/tool/call') {
      const rawTool = typeof params?.tool === 'string' ? params.tool : '';
      if (turn.gitEnv && isGitTool(rawTool) && !params.namespace && turn.submitted && params.threadId === this._nativeId
        && typeof params.turnId === 'string' && params.turnId && (!turn.turnId || params.turnId === turn.turnId)
        && typeof params.callId === 'string' && params.callId) {
        const callId = params.callId;
        turn.sink.emit({ kind: 'tool', phase: 'call', callId, tool: rawTool, args: params.arguments });
        const result = await runGitTool(this.spec.cwd, rawTool, params.arguments, turn.gitEnv)
          .catch(() => ({ success: false, text: 'Git inspection failed on the host.' }));
        turn.sink.emit({ kind: 'tool', phase: 'result', callId, tool: rawTool, success: result.success, text: result.text });
        await server.rpc.respond(id, { success: result.success, contentItems: [{ type: 'inputText', text: result.text }] });
        return;
      }
      const hasHostPrefix = rawTool.startsWith(CODEX_HOST_TOOL_PREFIX);
      const toolName = hasHostPrefix ? rawTool.slice(CODEX_HOST_TOOL_PREFIX.length) : '';
      const callId = typeof params?.callId === 'string' && params.callId ? params.callId : randomUUID();
      if (!hasHostPrefix || Boolean(params?.namespace) || !toolName || !turn.allowedHostTools.has(toolName)) {
        turn.sink.emit({ kind: 'diagnostic', level: 'warn', text: `Refused ungranted Codex tool call: ${rawTool.slice(0, 60) || 'unknown'}` });
        await server.rpc.respond(id, {
          success: false,
          contentItems: [{ type: 'inputText', text: 'This tool is not available to this agent.' }],
        });
        return;
      }
      if (!this.cards.canOfferInteractiveTool(toolName, turn.turnSource)) {
        await server.rpc.respond(id, {
          success: false,
          contentItems: [{ type: 'inputText', text: `Tool '${toolName}' is excluded for Watcher outside source '${turn.turnSource}'.` }],
        });
        return;
      }
      if (!turn.sink.invokeHostTool) {
        await server.rpc.respond(id, {
          success: false,
          contentItems: [{ type: 'inputText', text: 'Host tool callback is not attached.' }],
        });
        return;
      }
      const result: ProviderHostToolResult = await turn.sink.invokeHostTool({
        callId,
        toolName,
        input: params?.arguments ?? {},
        nativeTurnId: turn.turnId,
      });
      await server.rpc.respond(id, {
        success: result.success,
        contentItems: [
          { type: 'inputText', text: result.text },
          ...codexPictureItems(result.pictures),
        ],
      });
      return;
    }

    // MCP Elicitation request (Fix X6 via codex-elicitation.ts).
    if (method === ELICITATION_METHOD) {
      const plan = planElicitation(params, (srv) => trusted || turn.permittedMcp?.has(srv) === true);
      if (plan.kind === 'refuse') {
        turn.sink.emit({ kind: 'diagnostic', level: 'warn', text: plan.reason });
        await server.rpc.respond(id, elicitationRefusal(plan.action));
        return;
      }
      if (trusted && plan.shape === 'approval' && plan.toolCall) {
        // LIVE-ASSUMPTION (LIVE-CHECK-1-CODEX): Codex app-server accepts MCP elicitation approval responses
        // produced by v1 `elicitationAnswer(plan, { decision: 'allow-once' })` (`{ action: 'accept', content: {}, _meta: null }`).
        await server.rpc.respond(id, elicitationAnswer(plan, { decision: 'allow-once' }));
        return;
      }
      await this.openInteractiveControl(server, id, turn, {
        kind: plan.shape === 'form' ? 'question' : 'approval',
        title: plan.title,
        detail: plan.detail,
        decisions: plan.decisions,
        questions: plan.questions,
        args: plan.args,
        onResponse: async (response) => {
          const answer = elicitationAnswer(plan, {
            decision: response.decision,
            answers: response.answers ? Object.fromEntries(Object.entries(response.answers).map(([k, v]) => [k, [...v]])) : undefined,
          });
          await server.rpc.respond(id, answer);
        },
        elicitationPlan: plan,
      });
      return;
    }

    // User input questions (`item/tool/requestUserInput`), reusing v1 secret refusal & Watcher outside-source exclusion.
    if (method === 'item/tool/requestUserInput') {
      const rawQuestions = Array.isArray(params?.questions) ? params.questions : [];
      // v1 `codex.ts:664`: refuse secret questions immediately without retaining or displaying question content.
      if (rawQuestions.some((q: any) => q?.isSecret === true)) {
        await server.rpc.respondError(
          id,
          -32602,
          'Secret input is unsupported by the managed interface; no answer is collected or stored.',
        );
        turn.sink.emit({
          kind: 'diagnostic',
          level: 'warn',
          text: 'A secret-input request was refused. No question content or answer was retained.',
        });
        return;
      }
      if (!this.cards.canOfferInteractiveTool('show_question', turn.turnSource)) {
        await server.rpc.respond(id, { answers: {} });
        return;
      }
      // v1 `codex.ts:662`: never offer "always / session / remember" options on MCP tool approval questions.
      const remembers = (q: any, label: string) =>
        String(q?.id).startsWith('mcp_tool_call_approval') && /session|always|don't ask|remember/i.test(label);
      const questions: RuntimeQuestion[] = rawQuestions.slice(0, 12).map((q: any, i: number) => ({
        id: String(q?.id ?? i),
        question: String(q?.question ?? ''),
        options: Array.isArray(q?.options)
          ? q.options.map((o: any) => String(o?.label ?? o)).filter((label: string) => !remembers(q, label))
          : [],
        multiple: false,
      }));
      // v1 `codex.ts:673`: Trusted auto-answers MCP tool approval questions with one-time yes.
      if (trusted && questions.length > 0 && rawQuestions.every((q: any) => String(q?.id).startsWith('mcp_tool_call_approval'))) {
        const yes = (q: RuntimeQuestion) => q.options.find((o) => /^allow\b/i.test(o));
        if (questions.every((q) => Boolean(yes(q)))) {
          await server.rpc.respond(id, {
            answers: Object.fromEntries(questions.map((q) => [q.id, { answers: [yes(q)!] }])),
          });
          turn.sink.emit({
            kind: 'diagnostic',
            level: 'info',
            text: 'An MCP tool approval was answered with a one-time yes by Lattice Aspect (Trusted).',
          });
          return;
        }
      }
      await this.openInteractiveControl(server, id, turn, {
        kind: 'question',
        title: 'Codex needs your input',
        detail: questions.map((q) => q.question).join('\n'),
        decisions: ['answer', 'cancel'],
        questions,
        args: params,
        onResponse: async (response) => {
          const answers = Object.fromEntries(
            questions.map((q) => [q.id, { answers: response.decision === 'cancel' ? [] : [...(response.answers?.[q.id] ?? [])] }]),
          );
          await server.rpc.respond(id, { answers });
        },
      });
      return;
    }

    // Command / FileChange / Permissions approvals (B1: direct reuse of v1 `confinedGrant` & `canonicalGrant`).
    if (
      method === 'item/commandExecution/requestApproval'
      || method === 'item/fileChange/requestApproval'
      || method === 'item/permissions/requestApproval'
    ) {
      const isPerm = method === 'item/permissions/requestApproval';
      const isCommand = method === 'item/commandExecution/requestApproval';
      if (trusted) {
        // Under Trusted (v1 `codex.ts:681`), unexpected escalation requests are declined safely.
        await server.rpc.respond(id, isPerm ? { permissions: {}, scope: 'turn' } : { decision: 'decline' });
        turn.sink.emit({
          kind: 'diagnostic',
          level: 'warn',
          text: `Codex asked for approval (${method}) although it runs Trusted, with its own full access and approval policy never. Lattice Aspect declined it and granted nothing.`,
        });
        return;
      }

      const runtimeSpec = this.buildV1RuntimeSpec();
      const scoped = isPerm && confinedGrant(runtimeSpec, params?.permissions);
      // An approved command or file change leaves the sandbox, so its card says so and only the person allows it, one request
      // at a time and never in Project Restricted (codex-escalation.ts, 2026-12-30).
      const outside = { restricted: this.config.access === 'restricted', cwd: this.spec.cwd };
      const escalation = isPerm ? undefined : isCommand ? codexCommandEscalation(params, outside) : codexFileEscalation(params, { ...outside, edits: turn.fileItems.get(String(params?.itemId ?? '')) });
      const title = escalation ? escalation.title : 'Codex requests a scoped permission grant';
      const detail = escalation ? escalation.detail : scoped
        ? `${String(params?.reason ?? 'Selected project access')}\n${JSON.stringify(params?.permissions)}\nThe grant lasts for this native turn.`
        : `${String(params?.reason ?? 'Additional access requested')}\nIt asks for more than this agent’s own folders, so you can only say no.`;

      // commands & file changes offer what codex-escalation.ts decides ('allow-once' only when the card can show them);
      // confined permission grants offer ['allow-turn', 'deny'] (and unconfined permission grants offer ['deny', 'cancel']).
      await this.openInteractiveControl(server, id, turn, {
        kind: 'approval',
        title,
        detail,
        ...(escalation?.parts ? { parts: escalation.parts } : {}),
        decisions: escalation ? escalation.decisions : scoped ? ['allow-turn', 'deny'] : ['deny', 'cancel'],
        args: params,
        onResponse: async (response) => {
          // refuse `allow-once` wherever the card did not offer it — it would widen runtime policy beyond the enforced scope.
          if (response.decision === 'allow-once' && !escalation?.decisions.includes('allow-once')) {
            throw coded('This approval would widen runtime policy beyond the enforced scope.', 'FORBIDDEN');
          }
          if (isPerm) {
            // Re-check permissions at answer time via v1 `canonicalGrant` (NEVER echo `params.permissions` unchanged!).
            const liveSpec = this.buildV1RuntimeSpec();
            const grant = response.decision === 'allow-turn' ? canonicalGrant(liveSpec, params?.permissions) : undefined;
            if (response.decision === 'allow-turn' && !grant) {
              throw coded('The selected grant is no longer confined to the work location.', 'FORBIDDEN');
            }
            // LIVE-ASSUMPTION (LIVE-CHECK-1-CODEX): Codex app-server accepts canonicalized `{ permissions: { fileSystem }, scope: 'turn' }` on `item/permissions/requestApproval`.
            await server.rpc.respond(id, {
              permissions: grant ? { fileSystem: grant } : {},
              scope: 'turn',
            });
          } else {
            if (response.decision !== 'deny' && response.decision !== 'cancel' && response.decision !== 'allow-once') {
              throw coded('This approval would widen runtime policy beyond the enforced scope.', 'FORBIDDEN');
            }
            // Codex's own one-time answers: `accept`, `decline`, `cancel`; `acceptForSession` and its rule amendments are never sent.
            await server.rpc.respond(id, { decision: codexEscalationAnswer(response.decision) });
          }
        },
      });
      return;
    }

    // Unknown server request refused fail-closed.
    await server.rpc.respondError(id, -32601, `Unsupported server request '${method}'.`);
  }

  private async openInteractiveControl(
    _server: PooledCodexServer,
    _rpcId: string | number,
    turn: ActiveCodexTurn,
    opts: {
      readonly kind: 'approval' | 'question';
      readonly title: string;
      readonly detail: string;
      readonly decisions: readonly RuntimeDecision[];
      readonly questions?: readonly RuntimeQuestion[];
      readonly args?: unknown;
      readonly parts?: ProviderControlRequest['parts'];
      readonly elicitationPlan?: Extract<ElicitationPlan, { kind: 'ask' }>;
      readonly onResponse: (response: ProviderControlResponse) => Promise<void>;
    },
  ): Promise<void> {
    const requestId = randomUUID();
    const request: ProviderControlRequest = {
      requestId,
      sessionId: this.sessionId,
      operationId: turn.input.operationId,
      kind: opts.kind,
      title: opts.title,
      detail: opts.detail,
      ...(opts.parts ? { parts: opts.parts } : {}),
      scope: this.spec.cwd,
      decisions: opts.decisions,
      ...(opts.questions?.length ? { questions: opts.questions } : {}),
      args: opts.args,
      createdAt: new Date().toISOString(),
    };

    try {
      this.cards.openControl(request, (response) => this.resolvePendingControl(response));
    } catch (error) {
      turn.sink.emit({ kind: 'diagnostic', level: 'error', text: 'Could not open this request. A matching request may already be pending.' });
      throw error;
    }
    this.pendingControls.set(requestId, {
      kind: opts.elicitationPlan ? 'elicitation' : opts.kind,
      elicitationPlan: opts.elicitationPlan,
      resolve: opts.onResponse,
    });
    turn.sink.emit({ kind: 'control_request', request });
    turn.sink.requestControl?.(request, async (response) => {
      assertControlScope(response, request.sessionId, request.operationId, requestId);
      if (response.decision === 'allow-once' && !opts.decisions.includes('allow-once')) {
        throw coded('This approval would widen runtime policy beyond the enforced scope.', 'FORBIDDEN');
      }
      return this.respondControl(response);
    });
  }

  async respondControl(response: ProviderControlResponse): Promise<{ readonly accepted: boolean; readonly state: 'sent' | 'resolved' }> {
    assertControlScope(response, this.sessionId, this.activeTurn?.input.operationId);
    const res = await this.cards.respondControl(response);
    return { accepted: res.accepted, state: res.state };
  }

  private async resolvePendingControl(response: ProviderControlResponse): Promise<{ readonly accepted: boolean; readonly state: 'sent' | 'resolved' }> {
    const pending = this.pendingControls.get(response.requestId);
    if (!pending) return { accepted: false, state: 'resolved' };
    // Run validation & response BEFORE deleting pending control so FORBIDDEN attempts do not consume the control.
    await pending.resolve(response);
    this.pendingControls.delete(response.requestId);
    this.activeTurn?.sink.emit({
      kind: 'control_resolved',
      requestId: response.requestId,
      decision: response.decision,
      receipt: `resolved:${response.decision}`,
    });
    return { accepted: true, state: 'resolved' };
  }

  /** Requirement #5: Native title sync via `thread/name/set` (non-fatal if unsupported, returns honest result). */
  async renameTitle(title: string): Promise<{ readonly synced: boolean; readonly title: string }> {
    const clean = title.trim().slice(0, 200);
    if (!clean) {
      throw Object.assign(new Error('Title must be non-empty.'), { code: 'BAD_REQUEST' });
    }
    this._title = clean;

    if (this.closed || this.visibility === 'ephemeral-helper' || !this._nativeId) {
      return { synced: false, title: clean };
    }

    try {
      const { server } = await this.ensurePoolLease(this.activeTurn?.input.operationId ?? '');
      // LIVE-ASSUMPTION (LIVE-CHECK-1-CODEX): `thread/name/set` updates the thread's title on the Codex server.
      await server.rpc.request('thread/name/set', {
        threadId: this._nativeId,
        name: clean,
      });
      this.activeTurn?.sink.emit({ kind: 'title_synced', title: clean });
      return { synced: true, title: clean };
    } catch (nameErr) {
      this.activeTurn?.sink.emit({
        kind: 'diagnostic',
        level: 'warn',
        text: `Non-fatal Codex thread/name/set failure during rename: ${nameErr instanceof Error ? nameErr.message : String(nameErr)}`,
      });
      return { synced: false, title: clean };
    }
  }

  async fork(_opts: { readonly newSessionId: string; readonly title?: string }): Promise<ProviderSession> {
    throw unsupportedCodexCapability('fork', 'v1 does not fork Codex threads and thread/fork is not verified in CODEX_CONTRACT.');
  }

  async rewind(_opts: { readonly toTurnId?: string; readonly steps?: number }): Promise<{ readonly rewound: boolean; readonly nativeId?: string }> {
    throw unsupportedCodexCapability('rewind', 'v1 does not rewind Codex turns and thread/rollback is not verified in CODEX_CONTRACT.');
  }

  async compact(_opts?: { readonly instructions?: string }): Promise<{ readonly compacted: boolean; readonly summary?: string }> {
    throw unsupportedCodexCapability('compact', 'v1 observes passive contextCompaction / thread/compacted only; active compaction RPC is not verified in CODEX_CONTRACT.');
  }

  /**
   * Requirement #5 (Sibling stop isolation):
   * Calls `turn/interrupt` ONLY for this conversation's `{ threadId, turnId }`.
   * NEVER terminates the pooled `codex app-server` or disturbs sibling conversations on the same pool!
   */
  async cancelTurn(
    operationId: string,
    opts?: { readonly cooperative?: boolean; readonly reason?: string },
  ): Promise<CancelTurnResult> {
    const turn = this.activeTurn;
    if (!turn || turn.input.operationId !== operationId) {
      return {
        cancelled: false,
        cooperative: opts?.cooperative !== false,
        executionEnded: false,
        resourcesReleased: false,
        detail: `No active Codex turn matches operation '${operationId}'.`,
      };
    }

    this.cards.cancelForTurn(operationId, opts?.reason ?? 'cancelled', this.sessionId);
    turn.interruptRequested ??= opts?.reason ?? 'Stopped by the user.';
    const server = this.lease?.server;
    if (turn.submitted && turn.turnId) this.requestInterrupt(turn, server, this._nativeId, turn.turnId);
    return {
      cancelled: true, cooperative: true, executionEnded: false, resourcesReleased: false,
      detail: turn.submitted
        ? 'Stop requested. Waiting for Codex to confirm the end of this turn.'
        : 'Stopped before Codex input. Waiting for startup checks.',
    };
  }

  private requestInterrupt(turn: ActiveCodexTurn, server: PooledCodexServer | undefined, threadId: string | undefined, turnId: unknown): void {
    if (turn.settled || turn.interruptSent) return;
    turn.interruptSent = true;
    // The RPC acknowledges receipt only. Keep the route and sibling leases live while
    // waiting for a matching terminal event. Silence or RPC failure cannot prove exit.
    turn.interruptDeadline = setTimeout(() => {
      if (turn.settled) return;
      this.identityRules.markTurnCommitted(this.sessionId, 'unknown');
      turn.resolve({
        operationId: turn.input.operationId, state: 'unknown',
        ...(turn.turnId ? { nativeTurnId: turn.turnId } : {}),
        error: 'Codex did not confirm the end of this turn after Stop. Check the runtime before continuing.',
        executionEnded: false, resourceState: 'release_unconfirmed',
      });
    }, this.driverOpts.closeInterruptTimeoutMs ?? 5_000);
    turn.interruptDeadline.unref?.();
    if (!server || server.isClosed() || !threadId || typeof turnId !== 'string' || !turnId) return;
    void server.interruptTurn(threadId, turnId).catch(() => {
      if (!turn.settled) turn.sink.emit({ kind: 'diagnostic', level: 'warn', text: 'Codex did not acknowledge Stop. Waiting for the turn to end.' });
    });
  }

  ownedProcesses(): readonly OwnedProcessIdentity[] {
    if (this.closed || !this.lease || this.lease.isReleased() || this.lease.server.isClosed()) return [];
    const id = this.lease.server.rpc.currentIdentity?.();
    return id && Number.isInteger(id.pid) && id.pid > 0 && Boolean(id.createdAt) && Boolean(id.executable) ? [id] : [];
  }

  async close(reason?: string): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const active = this.activeTurn ?? this.unconfirmedTurn;
    const server = this.lease?.server;
    const threadId = this._nativeId;

    this.pendingControls.clear();
    let keepLeaseHeld = false;

    if (active && !active.settled) {
      this.cards.cancelForTurn(active.input.operationId, reason ?? 'session_closed', this.sessionId);
      if (!active.submitted) {
        active.resolve({
          operationId: active.input.operationId,
          state: 'interrupted',
          ...(active.turnId ? { nativeTurnId: active.turnId } : {}),
          error: reason ?? 'Codex session closed before turn submission.',
          executionEnded: true,
          resourceState: 'resources_released',
        });
        // A resume or fork already on the wire can still acquire the writer.
        // Let startup return its exact ID before releasing this session's lease.
        await this.turnQueue;
      } else {
        if (server && !server.isClosed() && threadId && active.turnId) {
          const waitMs = Math.max(0, this.driverOpts.closeInterruptTimeoutMs ?? 2_000);
          void server.interruptTurn(threadId, active.turnId).catch(() => undefined);
          let timer: NodeJS.Timeout | undefined;
          await Promise.race([
            active.settledPromise,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, waitMs);
              timer.unref?.();
            }),
          ]);
          if (timer) clearTimeout(timer);
        }

        const serverExited = !server || server.isClosed() || Boolean(server.rpc.hasConfirmedExit?.());
        if (!active.settled) {
          // Fault 9: Unconfirmed active turn during close() MUST settle as `unknown` (`executionEnded: false`,
          // `release_unconfirmed`) — NEVER `interrupted`!
          this.identityRules.markTurnCommitted(this.sessionId, 'unknown');
          active.resolve({
            operationId: active.input.operationId,
            state: 'unknown',
            ...(active.turnId ? { nativeTurnId: active.turnId } : {}),
            error: reason ?? 'Codex session closed while turn was active without completion receipt.',
            executionEnded: false,
            resourceState: 'release_unconfirmed',
          });
          if (!serverExited && this.lease) {
            keepLeaseHeld = true;
          }
        }
      }
    }

    // A timed-out Stop can settle before close begins. Its result is not proof of exit.
    if (this.unconfirmedTurn && server && !server.isClosed() && !server.rpc.hasConfirmedExit?.()) keepLeaseHeld = true;
    if (keepLeaseHeld && this.lease && server) {
      // Fault 9 + Sweep 3 Item 3: KEEP the pool lease held & marked unconfirmed during the bounded grace window
      // until turn/completed, turn/interrupted, or server exit evidences release; if the window expires without
      // confirmation, CodexServerPool force-ends the server under custody, verifies exit, emits a diagnostic, and
      // evicts the retired entry so subsequent sessions acquire a fresh server cleanly.
      const heldLease = this.lease;
      let released = false;
      let unsubRoute: (() => void) | undefined;
      let unsubExit: (() => void) | undefined;

      const releaseOnEvidence = () => {
        if (released) return;
        released = true;
        unsubRoute?.();
        unsubRoute = undefined;
        unsubExit?.();
        unsubExit = undefined;
        if (this.lease === heldLease) {
          this.lease = undefined;
        }
        this.unconfirmedTurn = undefined;
        void this.unloadThread(server);
        heldLease.release();
      };

      heldLease.markUnconfirmed({
        reason: reason ?? 'Codex turn did not confirm completion or interrupt before unconfirmed lease grace timeout.',
        ...(this.driverOpts.unconfirmedLeaseTimeoutMs !== undefined
          ? { timeoutMs: this.driverOpts.unconfirmedLeaseTimeoutMs }
          : {}),
        onEvicted: (info) => {
          active?.sink.emit({
            kind: 'diagnostic',
            level: 'warn',
            text: `unconfirmed_lease_evicted: pool=${info.poolKey.slice(0, 8)} pid=${info.pid} lease=${info.leaseId} reason=${info.reason}`,
          });
          releaseOnEvidence();
        },
        onForceFailed: (info) => {
          active?.sink.emit({
            kind: 'diagnostic',
            level: 'error',
            text: `unconfirmed_lease_force_failed: pool=${info.poolKey.slice(0, 8)} pid=${info.pid} lease=${info.leaseId} reason=${info.reason}`,
          });
        },
      });

      this.unregisterRoute?.();
      this.unregisterRoute = undefined;
      if (threadId && !server.isClosed()) {
        unsubRoute = server.registerThreadRoute({
          threadId,
          getActiveTurnId: () => active?.turnId,
          onNotification: (method, params) => {
            if (method === 'turn/completed' || method === 'turn/interrupted') {
              const notifTurnId = typeof params?.turn?.id === 'string'
                ? params.turn.id
                : typeof params?.turnId === 'string'
                  ? params.turnId
                  : undefined;
              const notifiedThread = params?.threadId ?? params?.thread?.id;
              if (active?.turnId && notifTurnId === active.turnId && (!notifiedThread || notifiedThread === threadId)) {
                releaseOnEvidence();
              }
            }
          },
          onServerRequest: async (id) => {
            await server.rpc.respondError(id, -32003, 'Codex session is closing; server request refused.').catch(() => undefined);
          },
          onTransportExit: () => {
            releaseOnEvidence();
          },
        });
      }

      unsubExit = server.rpc.onExit(() => {
        releaseOnEvidence();
      });
      if (server.isClosed() || server.rpc.hasConfirmedExit?.()) {
        releaseOnEvidence();
      }
    } else {
      await this.releaseLease();
    }

    this.onClosed();
  }
}

export class CodexV3Driver implements ProviderDriver {
  readonly id = 'codex' as const;
  readonly lifecycle = 'pooled' as const;
  readonly capabilities: ProviderCapabilities = {
    streaming: true,
    cooperativeStop: true,
    interactiveApprovals: true,
    interactiveQuestions: true,
    hostTools: true,
    mcpGating: true,
    mcpReadOnly: true,
    attachments: true,
    directImages: true,
    toolPictures: true,
    nativeTitleSync: true,
    ephemeralHelperMode: true,
    backgroundTasks: false,
    subagents: true,
    // Declared strictly false until natively implemented & tested (enforced by ProviderRegistry).
    fork: false,
    rewind: false,
    compact: false,
    confinementModes: ['read-only', 'project-restricted', 'standard-local', 'trusted'] as const,
  };

  readonly pool: CodexServerPool;
  private readonly sessions = new Map<string, CodexProviderSession>();
  private readonly identityRules: IdentityRules;
  private readonly cards: CardAndApprovalManager;
  private readonly discoveryCache = new Map<string, CodexDiscoverySnapshot>();
  private cachedRestrictedProbe?: { readonly key: string; readonly at: number; readonly result: RestrictedProbe };

  constructor(private readonly options: CodexDriverOptions = {}) {
    this.pool = options.pool ?? new CodexServerPool({
      transportFactory: options.transportFactory,
      schemaValidator: options.schemaValidator,
      ...(options.unconfirmedLeaseTimeoutMs !== undefined ? { unconfirmedLeaseTimeoutMs: options.unconfirmedLeaseTimeoutMs } : {}),
      ...(options.unconfirmedLeaseRetryMs !== undefined ? { unconfirmedLeaseRetryMs: options.unconfirmedLeaseRetryMs } : {}),
      ...(options.unconfirmedLeaseMaxRetryMs !== undefined ? { unconfirmedLeaseMaxRetryMs: options.unconfirmedLeaseMaxRetryMs } : {}),
      ...(options.onPoolDiagnostic ? { onDiagnostic: options.onPoolDiagnostic } : {}),
      binary: options.binary,
      env: options.env,
      route: options.route,
      ...(options.resolveConfig ? { resolveConfig: options.resolveConfig } : {}),
      ...(options.resolveConfigAsync ? { resolveConfigAsync: options.resolveConfigAsync } : {}),
      ...(options.providerBroker ? { providerBroker: options.providerBroker } : {}),
    });
    this.identityRules = options.identityRules ?? new IdentityRules();
    this.cards = options.cards ?? new CardAndApprovalManager();
  }

  private async requireRestrictedProbe(liveCfg: CodexLiveDriverConfig, node?: NodeToolchain): Promise<RestrictedProbe> {
    const probeKey = JSON.stringify({
      binary: liveCfg.binary ? codexBinaryIdentity(liveCfg.binary) : '', route: liveCfg.route ?? null,
      node: node ? [codexBinaryIdentity({ path: node.node, needsShell: false }), node.dir, node.version, node.npm] : null,
    });
    const now = Date.now();
    if (this.cachedRestrictedProbe && this.cachedRestrictedProbe.key === probeKey) {
      const { result } = this.cachedRestrictedProbe;
      const ttl = result.ok && result.network?.ok && (!node || result.toolchain?.ok) ? 6 * 3600_000 : 5 * 60_000;
      if (now - this.cachedRestrictedProbe.at < ttl) {
        return this.cachedRestrictedProbe.result;
      }
    }
    const result = this.options.restrictedProbeRunner
      ? await this.options.restrictedProbeRunner(node)
      : liveCfg.binary
        ? await probeRestricted(
          liveCfg.binary,
          buildCodexPoolEnvironment(this.options.env, liveCfg.route, liveCfg.binary.path),
          undefined, undefined, node,
        )
        : {
          ok: false,
          at: new Date().toISOString(),
          detail: 'No Codex binary configured for AppContainer self-test.',
          checks: [],
        };
    this.cachedRestrictedProbe = { key: probeKey, at: now, result };
    return result;
  }

  async openSession(spec: SessionOpenSpec): Promise<ProviderSession> {
    assertSessionVisibility(spec.visibility, spec.visibility === 'durable' ? 'user-conversation' : 'helper-run');
    const config = codexConfigForSession(spec, this.options.defaultModel);
    const session = new CodexProviderSession(
      spec,
      config,
      this.pool,
      this.options,
      this.identityRules,
      this.cards,
      this.discoveryCache,
      (live, node) => this.requireRestrictedProbe(live, node),
      this.capabilities,
      () => { this.sessions.delete(spec.sessionId); },
    );
    this.sessions.set(spec.sessionId, session);
    return session;
  }

  async respondControl(
    sessionId: string,
    response: ProviderControlResponse,
  ): Promise<{ readonly accepted: boolean; readonly state: 'sent' | 'resolved' }> {
    const session = this.sessions.get(sessionId);
    if (!session) return { accepted: false, state: 'resolved' };
    return session.respondControl(response);
  }

  async renameTitle(sessionId: string, title: string): Promise<{ readonly synced: boolean; readonly title: string }> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw Object.assign(new Error(`Codex session '${sessionId}' not found.`), { code: 'NOT_FOUND' });
    }
    return session.renameTitle(title);
  }

  async forkSession(_sessionId: string, _opts: { readonly newSessionId: string; readonly title?: string }): Promise<ProviderSession> {
    throw unsupportedCodexCapability('fork', 'v1 does not fork Codex threads and thread/fork is not verified in CODEX_CONTRACT.');
  }

  async rewindSession(_sessionId: string, _opts: { readonly toTurnId?: string; readonly steps?: number }): Promise<{ readonly rewound: boolean; readonly nativeId?: string }> {
    throw unsupportedCodexCapability('rewind', 'v1 does not rewind Codex turns and thread/rollback is not verified in CODEX_CONTRACT.');
  }

  async compactSession(_sessionId: string, _opts?: { readonly instructions?: string }): Promise<{ readonly compacted: boolean; readonly summary?: string }> {
    throw unsupportedCodexCapability('compact', 'v1 observes passive contextCompaction / thread/compacted only; active compaction RPC is not verified in CODEX_CONTRACT.');
  }

  async prewarm(spec: {
    readonly cwd: string;
    readonly confinement: ConfinementMode;
    readonly accountIdentity?: string;
    readonly config?: ManagedConfig;
    readonly allowedRoots?: readonly string[];
    readonly protectedRoots?: readonly string[];
    readonly attachmentRoots?: readonly string[];
    readonly hostTools?: readonly string[];
    readonly vaultWrite?: RuntimeSpec['vaultWrite'];
  }): Promise<WarmSlotHandle> {
    const fullSpec: SessionOpenSpec = {
      sessionId: `warm-${randomUUID().slice(0, 8)}`,
      provider: 'codex',
      cwd: spec.cwd,
      visibility: 'durable',
      confinement: spec.confinement,
      accountIdentity: spec.accountIdentity,
      config: spec.config,
      allowedRoots: spec.allowedRoots,
      protectedRoots: spec.protectedRoots,
      attachmentRoots: spec.attachmentRoots,
      hostTools: spec.hostTools,
      ...(spec.vaultWrite ? { vaultWrite: spec.vaultWrite } : {}),
    };
    const config = codexConfigForSession(fullSpec, this.options.defaultModel);
    // Compute the exact policy launchArgs & pool key (NEVER prewarm with empty args under a restricted key!).
    const prepared = await prepareCodexPoolLaunch(
      fullSpec,
      config,
      this.options,
      (live, node) => this.requireRestrictedProbe(live, node),
    );

    // Starts & initializes pooled app-server WITH full confinement launchArgs and WITHOUT calling `thread/start`!
    const warmed = await this.pool.prewarm(prepared.fields, prepared.launchArgs, prepared.liveCfg);
    return {
      slotId: `codex-warm-${randomUUID().slice(0, 8)}`,
      provider: 'codex',
      cwd: spec.cwd,
      confinement: spec.confinement,
      ...(spec.accountIdentity !== undefined ? { accountIdentity: spec.accountIdentity } : {}),
      threadStarted: false,
      createdAt: new Date().toISOString(),
      dispose: () => warmed.dispose(),
    };
  }

  async dispose(): Promise<void> {
    const active = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(active.map((s) => s.close().catch(() => undefined)));
    await this.pool.disposeAll();
  }
}
