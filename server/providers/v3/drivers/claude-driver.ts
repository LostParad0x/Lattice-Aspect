import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { ManagedConfig, OwnedProcessIdentity, RuntimeDecision, RuntimeQuestion, RuntimeTree } from '../../../../shared/unified.js';
import { domainAllowed, effectiveNetwork, normalDomain } from '../../../../shared/access.js';
import { CLAUDE_CHROME_SERVER, CLAUDE_TASK_LIST_TOOLS, claudeChrome, claudeCustomized, claudeGrantToolsOffered, claudeOffersNoTaskList } from '../../../../shared/tools.js';
import { coded } from '../../../lib/http.js';
import { assertProcessScopeOpen } from '../../../lib/process-scope.js';
import type { ResolvedBinary } from '../../common.js';
import { checkCommandLine, refusedOptions, reportedChecks, type CliChecks, type CliContract, type TurnCheck } from '../../../agents/managed/cli-checks.js';
import type { GrantScope, RuntimeNetwork, RuntimeSpec } from '../../../agents/managed/contract.js';
import {
  CLAUDE_CONTRACT,
  CLAUDE_TOOL_SEARCH as V1_CLAUDE_TOOL_SEARCH,
  GREP_NAME_EXCLUDES,
  GREP_SECRET_EXCLUDES,
  HOST_SERVER as V1_HOST_SERVER,
  MAX_RESTORE_BYTES as V1_MAX_RESTORE_BYTES,
  SETTINGS_FOLDERS_CLOSED as V1_SETTINGS_FOLDERS_CLOSED,
  UNCHECKED_FILE_RESULT as V1_UNCHECKED_FILE_RESULT,
  canonicalClaudeInput,
  claudeDisallowed,
  claudeFileParts as v1ClaudeFileParts,
  claudeFileResult as v1ClaudeFileResult,
  claudeHoldsForNamedMcp as v1ClaudeHoldsForNamedMcp,
  claudeLaunchFlags as v1ClaudeLaunchFlags,
  claudePermissionDecision,
  claudeRequestParts as v1ClaudeRequestParts,
  claudeRunsOpen as v1ClaudeRunsOpen,
  claudeToolAllowed,
  claudeTools as v1ClaudeTools,
  claudeToolSearch as v1ClaudeToolSearch,
  grantedMcpServer as v1GrantedMcpServer,
  keptRoomProblem,
  ownedTransport,
  restoreClaudeTranscript as v1RestoreClaudeTranscript,
  vaultNoteFilter as v1VaultNoteFilter,
} from '../../../agents/managed/claude.js';
import {
  CLAUDE_USER_COMMANDS_PLUGIN,
  CLAUDE_USER_SKILLS_PLUGIN,
  claudeTypedCommand,
  claudeUserCommandNames,
  claudeUserCommandsCopy,
  claudeUserSkillNames,
  claudeUserSkillsCopy,
  installedClaudePlugins,
} from '../../../agents/managed/claude-customizations.js';
import {
  claudeEnvironment,
  claudeNotFoundReason,
  claudeSkipReason,
  selectedClaudeEnvironment,
  verifyClaudeAccount,
  verifyClaudeBinary,
  verifyClaudeSubscriptionSignIn,
  type ClaudeAuthRoute,
  type ClaudeRuntimeProfile,
} from '../../../agents/managed/claude-preflight.js';
import { claudeSignal } from '../../../agents/managed/limit-signals.js';
import type { ProtectedPlace } from '../../../agents/managed/path-policy.js';
import { contextBridgeEnvironment, fixtureEnvironment } from '../../../agents/managed/runtime-environment.js';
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
  type ProviderLifecycle,
  type ProviderSession,
  type ProviderTurnInput,
  type ProviderTurnResult,
  type ProviderTurnSink,
  type SessionOpenSpec,
  type WarmSlotHandle,
} from '../contract.js';
import { assertControlScope } from '../contract.js';
import { CardAndApprovalManager, IdentityRules, type TurnSourceOrigin } from '../core.js';

export const CLAUDE_HOST_SERVER = V1_HOST_SERVER;
export const CLAUDE_TOOL_SEARCH = V1_CLAUDE_TOOL_SEARCH;
export const CLAUDE_UNCHECKED_FILE_RESULT = V1_UNCHECKED_FILE_RESULT;
export const CLAUDE_SETTINGS_FOLDERS_CLOSED = V1_SETTINGS_FOLDERS_CLOSED;
export const CLAUDE_MAX_RESTORE_BYTES = V1_MAX_RESTORE_BYTES;
export const CLAUDE_ROUTE_REQUIRED_ERROR = 'In New agent, choose Use my Claude subscription after Claude Code confirms your subscription sign-in, or choose An Anthropic API key for separately billed use.';

/** Direct reuse of v1 `restoreClaudeTranscript` (Fix C12). */
export const restoreClaudeTranscript = v1RestoreClaudeTranscript;

const SHELL_TOOLS = ['PowerShell', 'Bash'] as const;
const RESOURCE_HELPERS = ['ListMcpResourcesTool', 'ReadMcpResourceTool', 'ReadMcpResourceDirTool'] as const;
const CONTEXT_BRIDGE_TOOL = /^mcp__agentic_context__(read_context|search_context)$/;
const CLAUDE_BUILTIN_PLUGINS = new Set(['cc-plugin-sec-default', 'cc-plugin-agents-md', 'cc-plugin-telemetry']);
const NAMED_MCP_WAIT_DEFAULT_MS = 30_000;
const LATE_MCP_POLL_DEFAULT_MS = 250;
const BACKGROUND_SHELLS_CAP = 8;

export const CLAUDE_GREP_SECRET_EXCLUDES: readonly string[] = GREP_SECRET_EXCLUDES;
export const CLAUDE_GREP_NAME_EXCLUDES: readonly string[] = GREP_NAME_EXCLUDES;

export const CLAUDE_V3_CONTRACT: CliContract = CLAUDE_CONTRACT;

export interface ClaudeTranscriptRestoreInput {
  readonly copyPath: string;
  readonly targetPath: string;
  /** When true, skips restore if target already exists; default false enforces v1 exclusive-create (CONFLICT if target exists). */
  readonly onlyIfMissing?: boolean;
}

export interface ClaudeTranscriptRestoreResult {
  readonly restored: boolean;
  readonly bytes: number;
  readonly targetPath: string;
}

export interface ClaudeBackgroundShellHandoff {
  readonly sessionId: string;
  readonly operationId: string;
  readonly generation: string;
  readonly cwd: string;
  readonly commands: readonly string[];
  readonly tree?: RuntimeTree;
}

export interface ClaudeNetworkGrantInput {
  readonly granted?: boolean;
  readonly grantId?: string;
  readonly hosts?: readonly string[];
  readonly domains?: readonly string[];
  readonly scopes?: readonly GrantScope[];
  readonly covered?: (detail: { readonly host?: string; readonly tool: string }) => boolean;
  readonly grant?: RuntimeNetwork['grant'];
}

export interface ClaudeStatusLineSnapshot {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedTokens?: number;
  /** Tokens written to the prompt cache (Anthropic's cache_creation_input_tokens), counted with the turn. */
  readonly cacheWriteTokens?: number;
  readonly costUsd?: number;
  readonly contextPercent?: number;
  readonly rateLimit?: unknown;
  readonly capturedAt: string;
}

export interface ClaudeBinarySpec {
  readonly kind: 'installed' | 'bundled';
  readonly path: string;
  readonly prefixArgs?: readonly string[];
  readonly identityFiles?: readonly string[];
  readonly label?: string;
  readonly version?: string;
  readonly needsShell?: boolean;
  readonly unavailableReason?: string;
  readonly configured?: boolean;
}

function toResolvedClaudeBinary(binary: ClaudeBinarySpec): ResolvedBinary {
  const needsShell = Boolean(binary.needsShell);
  if (binary.prefixArgs?.length) {
    return {
      path: binary.path,
      prefixArgs: [...binary.prefixArgs],
      needsShell,
      ...(binary.identityFiles?.length ? { identityFiles: [...binary.identityFiles] } : {}),
      ...(binary.label ? { display: binary.label } : {}),
      ...(binary.unavailableReason ? { unavailableReason: binary.unavailableReason } : {}),
    };
  }
  if (/\.[cm]?js$/i.test(binary.path)) {
    return {
      path: process.execPath,
      prefixArgs: [binary.path],
      needsShell,
      ...(binary.identityFiles?.length ? { identityFiles: [...binary.identityFiles] } : {}),
      ...(binary.label ? { display: binary.label } : {}),
      ...(binary.unavailableReason ? { unavailableReason: binary.unavailableReason } : {}),
    };
  }
  return {
    path: binary.path,
    needsShell,
    ...(binary.identityFiles?.length ? { identityFiles: [...binary.identityFiles] } : {}),
    ...(binary.label ? { display: binary.label } : {}),
    ...(binary.unavailableReason ? { unavailableReason: binary.unavailableReason } : {}),
  };
}

export interface ClaudeMcpServerStatus {
  readonly name: string;
  readonly status: 'connected' | 'pending' | 'failed' | 'disabled' | 'needs-auth' | string;
  readonly tools?: ReadonlyArray<{ readonly name: string }>;
}

export interface ClaudePermissionResult {
  readonly behavior: 'allow' | 'deny';
  readonly updatedInput?: Record<string, unknown>;
  readonly message?: string;
  readonly interrupt?: boolean;
}

export interface ClaudePreToolUseHookInput {
  readonly hook_event_name: 'PreToolUse';
  readonly tool_name: string;
  readonly tool_input?: Record<string, unknown>;
  readonly tool_use_id?: string;
}

export interface ClaudePreToolUseHookOutput {
  readonly hookSpecificOutput?: {
    readonly hookEventName: 'PreToolUse';
    readonly permissionDecision?: 'allow' | 'ask' | 'deny';
    readonly permissionDecisionReason?: string;
    readonly updatedInput?: Record<string, unknown>;
  };
}

export interface ClaudeSdkUserMessage {
  readonly type: 'user';
  readonly message: { readonly role: 'user'; readonly content: string | ReadonlyArray<Record<string, unknown>> };
  readonly parent_tool_use_id: null;
  readonly session_id: string;
  readonly uuid: string;
}

export type ClaudeExtraInputs = {
  readonly context?: RuntimeSpec['context'];
  readonly images?: readonly string[];
  readonly defaultEffort?: RuntimeSpec['defaultEffort'];
  readonly userSkills?: RuntimeSpec['userSkills'];
  readonly stagedSkills?: readonly string[];
  readonly attachmentImagesLeft?: ReadonlyArray<{ readonly name: string; readonly bytes: number; readonly reason: 'size' | 'count' }>;
  readonly vaultWrite?: { readonly path: string; readonly writer?: unknown };
};
type ExtendedClaudeOpenSpec = SessionOpenSpec & ClaudeExtraInputs;
type ExtendedClaudeTurnInput = ProviderTurnInput & ClaudeExtraInputs;

export interface ClaudeQueryLaunchOptions {
  readonly binary: ClaudeBinarySpec;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly generation: string;
  readonly custodyActionId?: string;
  readonly expectedSha256?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly resume?: string;
  readonly title?: string;
  readonly persistSession: boolean;
  readonly settingSources: readonly string[];
  readonly strictMcpConfig: boolean;
  readonly permissionMode: 'default';
  readonly permissionPrompts: 'host';
  readonly tools: readonly string[];
  readonly disallowedTools: readonly string[];
  readonly extraArgs: Readonly<Record<string, null>>;
  readonly mcpServers?: Readonly<Record<string, unknown>>;
  readonly plugins?: ReadonlyArray<{ readonly type: 'local'; readonly path: string }>;
  readonly skills?: 'all' | readonly string[];
  readonly hostToolInvoker?: (toolName: string, args: unknown, callId: string) => Promise<ProviderHostToolResult>;
  /** Each host tool's own input schema (JSON Schema, from the service's turn metadata), so Claude sees and sends its real arguments. */
  readonly hostToolSpecs?: readonly ClaudeHostToolSpec[];
  readonly settings: {
    readonly syncClaudeAiPlugins: false;
    readonly syncClaudeAiSkills: false;
    readonly disableClaudeAiConnectors: true;
    readonly disableSkillShellExecution: true;
    readonly disableBundledSkills?: boolean;
    readonly effortLevel?: string;
  };
  readonly preToolUse: (input: ClaudePreToolUseHookInput, toolUseId?: string) => Promise<ClaudePreToolUseHookOutput>;
  readonly canUseTool: (
    name: string,
    args: Record<string, unknown>,
    info: { readonly requestId?: string; readonly toolUseID: string; readonly signal?: AbortSignal },
  ) => Promise<ClaudePermissionResult>;
  readonly onStderrLine: (line: string) => void;
}

export interface ClaudeQueryHandle {
  readonly pid?: number;
  readonly generation?: string;
  readonly binary: ClaudeBinarySpec;
  [Symbol.asyncIterator](): AsyncIterator<any>;
  accountInfo?(): Promise<{ readonly apiProvider?: string; readonly apiKeySource?: string; readonly tokenSource?: string } | undefined>;
  initializationResult?(): Promise<{ readonly commands: readonly { readonly name: string; readonly builtin?: boolean }[] }>;
  mcpServerStatus?(): Promise<readonly ClaudeMcpServerStatus[]>;
  getContextUsage?(opts?: { readonly detail?: 'summary' }): Promise<unknown>;
  verifyPinned?(): Promise<void> | void;
  adopt?(): Promise<void> | void;
  tree?(): RuntimeTree | undefined;
  endOwned?(): Promise<void> | void;
  hasConfirmedExit?(): boolean;
  /** Captures exact custody process identity (`{ pid, createdAt, executable }`) for the live child process. */
  identify?(): Promise<void> | void;
  /** Live verified custody identities of the persistent Claude Code child process(es) held by this handle. */
  ownedProcesses?(): readonly OwnedProcessIdentity[];
  interrupt(): Promise<{ readonly still_queued?: readonly unknown[] } | void>;
  close(): Promise<void> | void;
}

export type ClaudeQueryFactory = (
  input: AsyncIterable<ClaudeSdkUserMessage>,
  options: ClaudeQueryLaunchOptions,
) => Promise<ClaudeQueryHandle> | ClaudeQueryHandle;

export type ClaudeCliChecker = (
  binary: ClaudeBinarySpec,
  args: readonly string[],
  open: boolean,
) => Promise<{ readonly checks?: CliChecks; readonly turnCheck: TurnCheck; readonly version: string }>;

export interface ClaudePolicyContext {
  readonly cwd: string;
  readonly config: ManagedConfig;
  readonly route?: ClaudeAuthRoute;
  readonly allowedRoots?: readonly string[];
  readonly protectedRoots?: readonly string[];
  readonly searchProtected?: readonly ProtectedPlace[];
  readonly attachmentRoots?: readonly string[];
  readonly vaultReadPath?: string;
  readonly vaultWritePath?: string;
  readonly mcpReadTools?: Readonly<Record<string, readonly string[]>>;
  readonly mcpServers?: Readonly<Record<string, unknown>>;
  readonly contextServer?: Record<string, unknown>;
  readonly hostTools?: readonly string[];
  readonly context?: RuntimeSpec['context'];
  readonly images?: readonly string[];
  readonly defaultEffort?: string;
  readonly userSkills?: RuntimeSpec['userSkills'];
  readonly stagedSkills?: readonly string[];
  readonly attachmentImagesLeft?: ReadonlyArray<{ readonly name: string; readonly bytes: number; readonly reason: 'size' | 'count' }>;
  readonly keptRoom?: () =>
    | { readonly conversation: number | boolean; readonly all: number | boolean }
    | Promise<{ readonly conversation: number | boolean; readonly all: number | boolean }>;
  /** Full v1 `RuntimeNetwork` object (from `ManagedSessions.turnNetwork`). */
  readonly network?: RuntimeNetwork;
  /** Structured network grant matcher/destinations checked fail-closed per destination (Fault 12). */
  readonly networkGrant?: ClaudeNetworkGrantInput;
  /** Legacy boolean flag: fails closed unless paired with explicit allowed domains/hosts or matcher. */
  readonly networkGranted?: boolean;
  /** C12: optional transcript restore inputs applied before resuming a native Claude session. */
  readonly transcriptRestore?: ClaudeTranscriptRestoreInput;
  /** C9: callback notified with adopted background shells when a turn finishes normally. */
  readonly onBackgroundShellHandoff?: (handoff: ClaudeBackgroundShellHandoff) => Promise<void> | void;
}

/** Truthful warm-slot handle returned by `ClaudeV3Driver.prewarm` (no Claude subprocess is started until a turn runs). */
export interface ClaudeWarmSlotHandle extends WarmSlotHandle {
  readonly provider: 'claude';
  readonly state: 'cold';
  readonly ready: false;
  readonly processStarted: false;
  readonly note: string;
}

/** Formats a Claude user skill name under v1's `user-skills:<name>` plugin prefix (`claude.ts:1158`). */
export function claudeExpectedSkillName(name: string): string {
  return name.startsWith(`${CLAUDE_USER_SKILLS_PLUGIN}:`) ? name : `${CLAUDE_USER_SKILLS_PLUGIN}:${name}`;
}

function omitTurnScopedInputs<T extends Partial<Pick<ClaudePolicyContext, 'context' | 'images' | 'attachmentImagesLeft'>>>(
  source: T,
): Omit<T, 'context' | 'images' | 'attachmentImagesLeft'> {
  const copy: Record<string, unknown> = { ...source };
  delete copy.context;
  delete copy.images;
  delete copy.attachmentImagesLeft;
  return copy as Omit<T, 'context' | 'images' | 'attachmentImagesLeft'>;
}

export interface ClaudeLiveDriverConfig {
  /** The one Claude Code a turn runs: the configured one, or the discovered one. Without it a turn is refused. */
  readonly installedBinary?: ClaudeBinarySpec;
  /** Ignored since 2026-12-10 (fail closed): never launched, kept so older callers still type-check. */
  readonly bundledBinary?: ClaudeBinarySpec;
  readonly route?: ClaudeAuthRoute;
  readonly profile?: ClaudeRuntimeProfile;
}

export interface ClaudeDriverOptions {
  readonly mode?: 'persistent' | 'per-turn';
  /** The one Claude Code a turn runs: the configured one, or the discovered one. Without it a turn is refused. */
  readonly installedBinary?: ClaudeBinarySpec;
  /** Ignored since 2026-12-10 (fail closed): never launched, kept so older callers still type-check. */
  readonly bundledBinary?: ClaudeBinarySpec;
  readonly env?: NodeJS.ProcessEnv;
  readonly route?: ClaudeAuthRoute;
  readonly profile?: ClaudeRuntimeProfile;
  /** Optional dynamic config reader invoked on each session open and turn so config.json changes take effect without restarting. */
  readonly resolveConfig?: () => ClaudeLiveDriverConfig;
  /** Optional async config reader awaited once at session open / turn start so cold binary caches warm off the service thread. */
  readonly resolveConfigAsync?: () => Promise<ClaudeLiveDriverConfig>;
  readonly defaultModel?: string;
  readonly queryFactory?: ClaudeQueryFactory;
  readonly cliChecker?: ClaudeCliChecker;
  readonly binaryVerifier?: (binary: ClaudeBinarySpec, cwd: string, env: NodeJS.ProcessEnv) => Promise<{ readonly version: string; readonly verify?: () => void }>;
  readonly subscriptionSignInVerifier?: (binary: ClaudeBinarySpec, sourceEnv: NodeJS.ProcessEnv, profile: ClaudeRuntimeProfile) => Promise<void>;
  readonly identityRules?: IdentityRules;
  readonly cards?: CardAndApprovalManager;
  readonly namedMcpWaitMs?: number;
  readonly lateMcpPollMs?: number;
  readonly policyStopTimeoutMs?: number;
  readonly policyContextProvider?: (spec: SessionOpenSpec) => Partial<ClaudePolicyContext>;
  readonly transcriptRestoreProvider?: (spec: SessionOpenSpec) => ClaudeTranscriptRestoreInput | undefined;
  readonly onBackgroundShellHandoff?: (handoff: ClaudeBackgroundShellHandoff) => Promise<void> | void;
}

function parseIpv4(value: string): number | undefined {
  const parts = value.split('.');
  if (parts.length !== 4) return undefined;
  let num = 0;
  for (const part of parts) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) return undefined;
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return undefined;
    num = ((num << 8) | octet) >>> 0;
  }
  return num;
}

function ipv4MatchesCidr(ip: number, cidr: string): boolean {
  const slash = cidr.indexOf('/');
  if (slash === -1) {
    const exact = parseIpv4(cidr);
    return exact !== undefined && exact === ip;
  }
  const base = parseIpv4(cidr.slice(0, slash));
  const prefixRaw = cidr.slice(slash + 1);
  if (base === undefined || !/^(0|[1-9][0-9]?)$/.test(prefixRaw)) return false;
  const prefix = Number(prefixRaw);
  if (prefix < 0 || prefix > 32) return false;
  if (prefix === 0) return false; // Refuse 0.0.0.0/0 wildcard catch-all fail-closed.
  const mask = prefix === 32 ? 0xffffffff : ((0xffffffff << (32 - prefix)) >>> 0);
  return ((ip & mask) >>> 0) === ((base & mask) >>> 0);
}

/**
 * Strictly checks whether a destination host is covered by an explicit allowlist of domains,
 * exact IPv4 addresses, or non-catch-all IPv4 CIDRs. Always fails closed when host or allowlist is empty.
 */
export function isNetworkDestinationCovered(host: string | undefined, allowedDestinations: readonly string[] | undefined): boolean {
  if (!host || typeof host !== 'string') return false;
  const normalizedHost = host.trim().toLowerCase().replace(/\.$/, '');
  if (!normalizedHost || !allowedDestinations?.length) return false;

  const hostIp = parseIpv4(normalizedHost);
  const domains: string[] = [];
  for (const entry of allowedDestinations) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim().toLowerCase();
    if (!trimmed) continue;
    if (hostIp !== undefined && (trimmed.includes('/') || parseIpv4(trimmed) !== undefined)) {
      if (ipv4MatchesCidr(hostIp, trimmed)) return true;
      continue;
    }
    const validDomain = normalDomain(trimmed);
    if (validDomain) domains.push(validDomain);
  }
  return domains.length > 0 && domainAllowed(normalizedHost, domains);
}

function buildV1RuntimeNetwork(ctx: ClaudePolicyContext): RuntimeNetwork | undefined {
  const configDomains = ctx.config.domains;
  if (ctx.network) {
    const net = ctx.network;
    return {
      granted: Boolean(net.granted),
      ...(net.grantId ? { grantId: net.grantId } : {}),
      scopes: [...net.scopes],
      covered: (detail) => {
        if (detail.host && configDomains?.length && !domainAllowed(detail.host, configDomains)) return false;
        return Boolean(net.covered(detail));
      },
      grant: (scope, detail) => net.grant(scope, detail),
    };
  }

  const grantObj = ctx.networkGrant ?? (ctx.config as unknown as { readonly networkGrant?: ClaudeNetworkGrantInput }).networkGrant;
  if (grantObj) {
    const destinations = [...(grantObj.hosts ?? []), ...(grantObj.domains ?? [])];
    const customCovered = typeof grantObj.covered === 'function' ? grantObj.covered : undefined;
    const hasScopedGate = Boolean(customCovered) || destinations.length > 0;
    return {
      granted: !hasScopedGate && Boolean(grantObj.granted) && Boolean(configDomains?.length),
      ...(grantObj.grantId ? { grantId: grantObj.grantId } : {}),
      scopes: [...(grantObj.scopes ?? [])],
      covered: (detail) => {
        if (detail.host && configDomains?.length && !domainAllowed(detail.host, configDomains)) return false;
        if (customCovered) {
          if (!customCovered(detail)) return false;
          if (destinations.length > 0) return isNetworkDestinationCovered(detail.host, destinations);
          return true;
        }
        if (destinations.length > 0) {
          return isNetworkDestinationCovered(detail.host, destinations);
        }
        return false;
      },
      grant: grantObj.grant ?? (() => undefined),
    };
  }

  if (ctx.networkGranted) {
    // Fault 12: NEVER widen to `covered: () => true`! Without an explicit matcher or destination list, fail closed.
    return {
      granted: false,
      scopes: [],
      covered: (detail) => (configDomains?.length ? isNetworkDestinationCovered(detail.host, configDomains) : false),
      grant: () => undefined,
    };
  }

  return undefined;
}

function applyClaudeTranscriptRestore(restore: ClaudeTranscriptRestoreInput | undefined): ClaudeTranscriptRestoreResult | undefined {
  if (!restore) return undefined;
  if (restore.onlyIfMissing && fs.existsSync(restore.targetPath)) {
    return { restored: false, bytes: 0, targetPath: restore.targetPath };
  }
  const { bytes } = v1RestoreClaudeTranscript(restore.copyPath, restore.targetPath);
  return { restored: true, bytes, targetPath: restore.targetPath };
}

function unsupportedClaudeCapability(capability: 'fork' | 'rewind' | 'compact' | 'nativeTitleSync', detail: string): Error {
  return Object.assign(
    new Error(`Claude V3 driver does not support '${capability}': ${detail}`),
    { code: 'UNSUPPORTED_CAPABILITY', capability, provider: 'claude' },
  );
}

/**
 * Builds an explicit allowlisted child environment for Claude using v1's `claudeEnvironment` /
 * `selectedClaudeEnvironment` builders (NEVER inherits raw `process.env`, and ALWAYS fails closed
 * when `route` is absent — matching v1 `claude.ts:803`!).
 */
export function buildClaudeChildEnv(
  source: NodeJS.ProcessEnv | undefined,
  route?: ClaudeAuthRoute,
  profile?: ClaudeRuntimeProfile,
): NodeJS.ProcessEnv {
  if (!route) {
    throw coded(CLAUDE_ROUTE_REQUIRED_ERROR, 'FORBIDDEN');
  }
  const raw = source ?? process.env;
  if (profile) {
    return selectedClaudeEnvironment(raw, route, profile);
  }
  return {
    ...claudeEnvironment(raw, route),
    ...fixtureEnvironment(source),
  };
}

/** Converts a v3 `ClaudePolicyContext` into v1's `RuntimeSpec` so v3 calls v1's exact guard code directly. */
export function toV1ClaudeRuntimeSpec(ctx: ClaudePolicyContext, actionId = 'v3-turn', osId = 'v3-session'): RuntimeSpec {
  const readExtras = [...new Set([...(ctx.attachmentRoots ?? []), ...(ctx.allowedRoots ?? [])])];
  const network = buildV1RuntimeNetwork(ctx);
  return {
    osId,
    actionId,
    cwd: ctx.cwd,
    text: '',
    config: ctx.config,
    ...(ctx.protectedRoots?.length ? { protectedRoots: [...ctx.protectedRoots] } : {}),
    ...(ctx.searchProtected?.length ? { searchProtected: [...ctx.searchProtected] } : {}),
    ...(readExtras.length ? { attachmentRoots: readExtras } : {}),
    ...(ctx.vaultReadPath ? { vaultRead: { path: ctx.vaultReadPath } } : {}),
    ...(ctx.vaultWritePath ? { vaultWrite: { path: ctx.vaultWritePath } } : {}),
    ...(ctx.mcpReadTools
      ? { mcpReadTools: Object.fromEntries(Object.entries(ctx.mcpReadTools).map(([k, v]) => [k, [...v]])) }
      : {}),
    ...(ctx.mcpServers ? { mcpServers: ctx.mcpServers as RuntimeSpec['mcpServers'] } : {}),
    ...(ctx.contextServer ? { contextServer: ctx.contextServer as RuntimeSpec['contextServer'] } : {}),
    ...(ctx.hostTools?.length
      ? {
        hostTools: {
          specs: ctx.hostTools.map((name) => ({ name, description: '', input: z.object({}) })),
          call: async () => ({ success: false, text: 'Host tool call must run via driver invoker.' }),
        },
      }
      : {}),
    ...(ctx.keptRoom
      ? {
        keptRoom: () => {
          const r = ctx.keptRoom!();
          if (r && typeof (r as Promise<unknown>).then === 'function') {
            // Async keptRoom must be awaited in handlePreToolUse; fail closed if invoked synchronously.
            return { conversation: 0, all: 0 };
          }
          const sync = r as { readonly conversation: number | boolean; readonly all: number | boolean };
          return { conversation: Number(sync.conversation), all: Number(sync.all) };
        },
      }
      : {}),
    ...(ctx.context ? { context: ctx.context } : {}),
    ...(ctx.images?.length ? { images: [...ctx.images] } : {}),
    ...(ctx.defaultEffort ? { defaultEffort: ctx.defaultEffort } : {}),
    ...(ctx.userSkills ? { userSkills: ctx.userSkills } : {}),
    ...(ctx.attachmentImagesLeft?.length ? { attachmentImagesLeft: ctx.attachmentImagesLeft.map((l) => ({ ...l })) } : {}),
    ...(network ? { network } : {}),
  };
}

/** Direct reuse of v1 `claudeFileResult` (Fix C1). */
export const claudeFileResult = v1ClaudeFileResult;

/** Direct reuse of v1 `claudeFileParts`. */
export const claudeFileParts = v1ClaudeFileParts;

/** Direct reuse of v1 `claudeRequestParts`. */
export const claudeRequestParts = v1ClaudeRequestParts;

export function claudeConfigForSession(spec: SessionOpenSpec, defaultModel?: string): ManagedConfig {
  const base = spec.config;
  const access = spec.confinement === 'trusted' || spec.confinement === 'standard-local'
    ? 'standard'
    : 'restricted';
  const approvals = spec.confinement === 'trusted'
    ? 'trusted'
    : base?.approvals ?? 'ask';
  const policy = spec.confinement === 'read-only'
    ? 'review'
    : base?.policy ?? (spec.confinement === 'trusted' ? 'workspace' : 'review');
  return {
    ...(base ?? { model: defaultModel ?? '', policy, trustRuntime: false }),
    trustRuntime: base?.trustRuntime ?? false,
    policy,
    access,
    approvals,
  };
}

export function claudeRunsOpen(config: ManagedConfig): boolean {
  return v1ClaudeRunsOpen({ config });
}

export function claudeToolSearchEnabled(config: ManagedConfig): boolean {
  return v1ClaudeToolSearch({ config });
}

export function claudeHoldsForNamedMcp(config: ManagedConfig): boolean {
  return v1ClaudeHoldsForNamedMcp({ config });
}

export function claudeBuildTools(
  config: ManagedConfig,
  hostTools: readonly string[] = [],
  confinedProfile = true,
): { readonly allowed: string[]; readonly required: string[]; readonly disallowed: string[] } {
  const hostSpec = hostTools.length
    ? { specs: hostTools.map((name) => ({ name, description: '', input: z.object({}) })), call: async () => ({ success: false, text: '' }) }
    : undefined;
  const { allowed, required } = v1ClaudeTools({ config, hostTools: hostSpec }, confinedProfile);
  const disallowed = claudeDisallowed(allowed, confinedProfile);
  return { allowed, required, disallowed };
}

/**
 * Direct reuse of v1 `claudeLaunchFlags`: ALWAYS passes `--restricted` (even on Trusted!),
 * and keeps `--disable-slash-commands` whenever `!customized` (never dropped on Trusted!).
 */
export function claudeLaunchFlags(opts: {
  readonly trusted?: boolean;
  readonly chrome: boolean;
  readonly customized: boolean;
  readonly namedMcp: boolean;
  readonly profile?: boolean;
}): Record<string, null> {
  return v1ClaudeLaunchFlags({
    chrome: opts.chrome,
    customized: opts.customized,
    profile: opts.profile ?? true,
    namedMcp: opts.namedMcp,
  });
}

export function claudeCommandLine(opts: Pick<ClaudeQueryLaunchOptions, 'extraArgs' | 'settingSources' | 'strictMcpConfig' | 'permissionMode' | 'permissionPrompts' | 'tools' | 'disallowedTools'>): string[] {
  return [
    ...Object.keys(opts.extraArgs).map((k) => `--${k}`),
    ...(opts.settingSources.length === 0 ? ['--setting-sources='] : [`--setting-sources=${opts.settingSources.join(',')}`]),
    ...(opts.strictMcpConfig ? ['--strict-mcp-config'] : []),
    '--permission-mode', opts.permissionMode,
    '--permission-prompts', opts.permissionPrompts,
    '--tools', opts.tools.join(','),
    ...(opts.disallowedTools.length ? ['--disallowedTools', opts.disallowedTools.join(',')] : []),
  ];
}

/** Direct reuse of v1 `vaultNoteFilter`. */
export const vaultNoteFilter = v1VaultNoteFilter;

export function evaluateClaudeToolPolicy(
  ctx: ClaudePolicyContext,
  allowedTools: readonly string[],
  name: string,
  input: Record<string, unknown>,
  opts: { readonly turnSource?: TurnSourceOrigin; readonly cards?: CardAndApprovalManager; readonly actionId?: string; readonly commandNames?: readonly string[] } = {},
): { readonly decision: 'allow' | 'ask' | 'deny'; readonly reason?: string; readonly updatedInput?: Record<string, unknown> } {
  const grants = ctx.config.grants;
  if (name === 'Skill' && grants?.includes('commands') && !grants.includes('plugins') && !grants.includes('skills')
    && (typeof input.skill !== 'string' || !opts.commandNames?.includes(input.skill))) {
    return { decision: 'deny', reason: 'Only the slash commands supplied to this turn are available.' };
  }
  // Watcher outside-source exclusion for interactive questions.
  if (
    (name === 'AskUserQuestion' || name === `mcp__${CLAUDE_HOST_SERVER}__show_question`)
    && opts.turnSource
    && opts.cards
    && !opts.cards.canOfferInteractiveTool('show_question', opts.turnSource)
  ) {
    return {
      decision: 'deny',
      reason: `Interactive question tool '${name}' is excluded for Watcher outside source '${opts.turnSource}'.`,
    };
  }

  if (CONTEXT_BRIDGE_TOOL.test(name)) {
    if (!ctx.contextServer) return { decision: 'deny', reason: 'Context bridge is not attached for this session.' };
    return { decision: 'allow', updatedInput: input };
  }

  if ((RESOURCE_HELPERS as readonly string[]).includes(name) && (ctx.config.mcp?.length || ctx.config.mcpRead?.length || ctx.contextServer)) {
    return { decision: 'allow', updatedInput: input };
  }

  const v1Spec = toV1ClaudeRuntimeSpec(ctx, opts.actionId);
  const mcpServer = v1GrantedMcpServer(v1Spec, name);
  if (!mcpServer && !name.startsWith(`mcp__${CLAUDE_HOST_SERVER}__`) && !allowedTools.includes(name)) {
    return { decision: 'deny', reason: `Tool ${name} is not permitted under this agent's configuration.` };
  }

  // Call v1's exact `claudeToolAllowed` + `canonicalClaudeInput` + `claudePermissionDecision` directly!
  const forbidden = claudeToolAllowed(v1Spec, name, input);
  if (forbidden) {
    return { decision: 'deny', reason: forbidden };
  }

  let updatedInput: Record<string, unknown>;
  try {
    updatedInput = canonicalClaudeInput(v1Spec, name, input);
  } catch (err) {
    return { decision: 'deny', reason: err instanceof Error ? err.message : String(err) };
  }

  if (name === 'AskUserQuestion') {
    return { decision: 'ask', updatedInput };
  }

  const v1Decision = claudePermissionDecision(v1Spec, name, input);
  return {
    decision: v1Decision ?? 'ask',
    updatedInput,
  };
}

class AsyncQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: item, done: false });
    } else {
      this.items.push(item);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      this.waiters.shift()!({ value: undefined as unknown as T, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.items.length > 0) {
          return Promise.resolve({ value: this.items.shift()!, done: false });
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined as unknown as T, done: true });
        }
        return new Promise<IteratorResult<T>>((resolve) => {
          this.waiters.push(resolve);
        });
      },
    };
  }
}

function resultTextFromContent(content: unknown): string | undefined {
  if (typeof content !== 'string') return undefined;
  return content.replace(/^\s*<tool_use_error>([\s\S]*)<\/tool_use_error>\s*$/, '$1').slice(0, 4000);
}

function numOrUndef(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

function extractStatusLineUsage(payload: any): ClaudeStatusLineSnapshot | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const ctx = payload.context_window ?? payload.contextWindow ?? payload.usage ?? payload;
  const inputTokens = numOrUndef(ctx.input_tokens ?? ctx.inputTokens ?? ctx.total_input_tokens);
  const outputTokens = numOrUndef(ctx.output_tokens ?? ctx.outputTokens ?? ctx.total_output_tokens);
  const cachedTokens = numOrUndef(ctx.cache_read_input_tokens ?? ctx.cachedTokens ?? ctx.cached_tokens);
  const cacheWriteTokens = numOrUndef(ctx.cache_creation_input_tokens ?? ctx.cacheWriteTokens);
  const costUsd = numOrUndef(payload.cost?.total_cost_usd ?? payload.total_cost_usd ?? payload.costUsd);
  const contextPercent = numOrUndef(ctx.used_percentage ?? ctx.percentage ?? payload.contextPercent);
  if (
    inputTokens === undefined
    && outputTokens === undefined
    && cachedTokens === undefined
    && cacheWriteTokens === undefined
    && costUsd === undefined
    && contextPercent === undefined
    && !payload.rate_limit_info
  ) {
    return undefined;
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens: Math.round(inputTokens) } : {}),
    ...(outputTokens !== undefined ? { outputTokens: Math.round(outputTokens) } : {}),
    ...(cachedTokens !== undefined ? { cachedTokens: Math.round(cachedTokens) } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens: Math.round(cacheWriteTokens) } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(contextPercent !== undefined ? { contextPercent } : {}),
    ...(payload.rate_limit_info ? { rateLimit: payload.rate_limit_info } : {}),
    capturedAt: new Date().toISOString(),
  };
}

function resolveLiveClaudeConfig(options: ClaudeDriverOptions): ClaudeLiveDriverConfig {
  if (options.resolveConfig) {
    return options.resolveConfig();
  }
  return {
    ...(options.installedBinary ? { installedBinary: options.installedBinary } : {}),
    ...(options.bundledBinary ? { bundledBinary: options.bundledBinary } : {}),
    ...(options.route ? { route: options.route } : {}),
    ...(options.profile ? { profile: options.profile } : {}),
  };
}

async function resolveLiveClaudeConfigAsync(options: ClaudeDriverOptions): Promise<ClaudeLiveDriverConfig> {
  if (options.resolveConfigAsync) {
    return options.resolveConfigAsync();
  }
  return resolveLiveClaudeConfig(options);
}

/** JSON with every object's keys in order, so the same schema always reads the same. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * A digest of the host tools' own definitions (Nebula's review, 2026-12-10): each tool's name, description and input
 * schema, in name order. A persistent Claude process registers them once at launch, so a changed schema or description
 * must change the launch fingerprint, or the process keeps the old one. Empty when there are none.
 */
export function claudeHostToolSpecsDigest(specs: readonly ClaudeHostToolSpec[] | undefined): string {
  if (!specs?.length) return '';
  const ordered = [...specs].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const h = createHash('sha256');
  for (const s of ordered) h.update(`${canonicalJson([s.name, s.description, s.parameters])}\n`);
  return h.digest('hex');
}

export function computeClaudeLaunchFingerprint(
  ctx: ClaudePolicyContext,
  allowed: readonly string[],
  disallowed: readonly string[],
  extraArgs: Readonly<Record<string, null>>,
  pluginRoots?: readonly string[],
  liveConfig?: ClaudeLiveDriverConfig,
  hostToolSpecs?: readonly ClaudeHostToolSpec[],
): string {
  const effectiveRoute = ctx.route ?? liveConfig?.route;
  const payload = {
    cwd: ctx.cwd,
    model: ctx.config.model ?? '',
    effort: ctx.config.effort ?? '',
    defaultEffort: ctx.config.effort ? '' : (ctx.defaultEffort ?? ''),
    open: claudeRunsOpen(ctx.config),
    tools: [...allowed].sort(),
    disallowedTools: [...disallowed].sort(),
    extraArgs: Object.keys(extraArgs).sort(),
    mcp: [...(ctx.config.mcp ?? [])].sort(),
    mcpRead: [...(ctx.config.mcpRead ?? [])].sort(),
    grants: [...(ctx.config.grants ?? [])].sort(),
    mcpServerNames: Object.keys(ctx.mcpServers ?? {}).sort(),
    hasContextServer: Boolean(ctx.contextServer),
    stagedSkills: [...(ctx.stagedSkills ?? [])].sort(),
    pluginRoots: pluginRoots ?? [],
    route: effectiveRoute ?? null,
    profile: liveConfig?.profile ?? null,
    installedBinaryPath: liveConfig?.installedBinary?.path ?? '',
    installedBinaryPrefixArgs: liveConfig?.installedBinary?.prefixArgs ?? [],
    installedBinaryNeedsShell: Boolean(liveConfig?.installedBinary?.needsShell),
    installedBinaryUnavailableReason: liveConfig?.installedBinary?.unavailableReason ?? '',
    installedBinaryConfigured: Boolean(liveConfig?.installedBinary?.configured),
    bundledBinaryPath: liveConfig?.bundledBinary?.path ?? '',
    hostToolSpecs: claudeHostToolSpecsDigest(hostToolSpecs),
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/** One host tool's own name, description and input schema (JSON Schema), as the service sends them with a turn. */
export interface ClaudeHostToolSpec {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

/** The host tool specs a turn's metadata carries (`metadata.hostToolSpecs`, set by the service), or none when malformed. */
export function claudeHostToolSpecsOf(metadata: Readonly<Record<string, unknown>> | undefined): ClaudeHostToolSpec[] | undefined {
  const raw = metadata?.hostToolSpecs;
  if (!Array.isArray(raw)) return undefined;
  const specs = raw.filter((s): s is ClaudeHostToolSpec => Boolean(s) && typeof s === 'object' && typeof (s as ClaudeHostToolSpec).name === 'string'
    && typeof (s as ClaudeHostToolSpec).description === 'string' && Boolean((s as ClaudeHostToolSpec).parameters) && typeof (s as ClaudeHostToolSpec).parameters === 'object' && !Array.isArray((s as ClaudeHostToolSpec).parameters));
  return specs.length ? specs : undefined;
}

/**
 * How a Lattice Aspect host tool is offered to Claude (2026-12-10). With its spec, the tool carries its own input schema,
 * rebuilt from the JSON Schema the service sent, so Claude sees the real arguments and sends them at the top level, and
 * they reach the host intact (the SDK keeps only keys its schema names). Without one (a caller that sent no specs), the
 * arguments travel as one object under `payload`, which is unwrapped before the host sees them.
 */
export function claudeHostToolDefinition(toolName: string, spec?: ClaudeHostToolSpec): { description: string; shape: Record<string, z.ZodType>; toInput: (args: unknown) => unknown } {
  if (spec) {
    try {
      const schema = z.fromJSONSchema({ ...spec.parameters, type: 'object' } as Parameters<typeof z.fromJSONSchema>[0]);
      if (schema instanceof z.ZodObject) {
        return { description: spec.description || `Lattice Aspect host tool ${toolName}`, shape: schema.shape as Record<string, z.ZodType>, toInput: (args) => args ?? {} };
      }
    } catch { /* an unreadable schema falls back to payload below */ }
  }
  return {
    description: `${spec?.description || `Lattice Aspect host tool ${toolName}`} Send its arguments as one object under payload.`,
    shape: { payload: z.record(z.string(), z.unknown()).optional() },
    toInput: (args) => {
      const inner = (args as { payload?: unknown } | undefined)?.payload;
      return inner && typeof inner === 'object' && !Array.isArray(inner) ? inner : {};
    },
  };
}

/**
 * Default production query factory bridging `@anthropic-ai/claude-agent-sdk` through v1's
 * `verifyClaudeBinary` executable pin + `ownedTransport` (Windows RuntimeJobs custody) + explicit allowlisted `env`.
 * NOTE: Never reads real credentials (`~/.claude/.credentials.json`) or sets a second `CLAUDE_CONFIG_DIR` (Rule 3).
 */
async function createDefaultClaudeQuery(
  input: AsyncIterable<ClaudeSdkUserMessage>,
  options: ClaudeQueryLaunchOptions,
): Promise<ClaudeQueryHandle> {
  assertProcessScopeOpen();
  // Fail closed (2026-12-10): the real launcher starts only a resolved, absolute Claude Code, never a name found on PATH.
  if (!path.isAbsolute(options.binary.path)) throw coded(claudeNotFoundReason(undefined), 'UNAVAILABLE');
  const resolvedBinary = toResolvedClaudeBinary(options.binary);
  const effectiveEnv: NodeJS.ProcessEnv = process.versions.electron && resolvedBinary.path === process.execPath
    ? { ...options.env, ELECTRON_RUN_AS_NODE: '1' }
    : options.env;
  const verified = await verifyClaudeBinary(resolvedBinary, options.cwd, effectiveEnv, options.expectedSha256);
  const owned = ownedTransport(
    resolvedBinary,
    () => effectiveEnv,
    options.custodyActionId,
    options.generation,
    options.onStderrLine,
  );
  owned.pin(verified.pin);

  // LIVE-ASSUMPTION (LIVE-CHECK-2-CLAUDE): `@anthropic-ai/claude-agent-sdk` `query()` keeps a single persistent
  // `claude.exe` child process alive while `prompt` async iterable remains open between user messages, routing
  // PreToolUse hooks and canUseTool callbacks across turns without re-spawning.
  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  const mcpServers: Record<string, any> = {};
  for (const [k, v] of Object.entries(options.mcpServers ?? {})) {
    if (k === 'agentic_context' && v && typeof v === 'object') {
      const srv = v as Record<string, any>;
      mcpServers[k] = { ...srv, env: contextBridgeEnvironment((srv.env ?? {}) as NodeJS.ProcessEnv) };
    } else {
      mcpServers[k] = v;
    }
  }
  if (options.hostToolInvoker) {
    const hostNames = options.tools
      .filter((t) => t.startsWith(`mcp__${CLAUDE_HOST_SERVER}__`))
      .map((t) => t.slice(`mcp__${CLAUDE_HOST_SERVER}__`.length));
    if (hostNames.length > 0) {
      const specByName = new Map((options.hostToolSpecs ?? []).map((s) => [s.name, s]));
      const tools = hostNames.map((toolName) => {
        const def = claudeHostToolDefinition(toolName, specByName.get(toolName));
        return sdk.tool(
        toolName,
        def.description,
        def.shape,
        async (args: unknown, extra: unknown) => {
          const callId = String((extra as { requestId?: unknown } | undefined)?.requestId ?? randomUUID());
          const res = await options.hostToolInvoker!(toolName, def.toInput(args), callId);
          const content: Array<Record<string, unknown>> = [{ type: 'text', text: res.text }];
          for (const pic of res.pictures ?? []) {
            content.push({ type: 'image', data: pic.data, mimeType: pic.mimeType });
          }
          return { content, ...(res.success ? {} : { isError: true }) } as any;
        },
      );
      });
      mcpServers[CLAUDE_HOST_SERVER] = sdk.createSdkMcpServer({
        name: CLAUDE_HOST_SERVER,
        version: '1.0.0',
        ...(options.tools.includes(CLAUDE_TOOL_SEARCH) ? { alwaysLoad: true } : {}),
        tools,
      });
    }
  }

  let exitConfirmed = false;
  const q = sdk.query({
    prompt: input as unknown as AsyncIterable<any>,
    options: {
      cwd: options.cwd,
      env: options.env,
      ...(options.model ? { model: options.model } : {}),
      ...(options.effort ? { effort: options.effort as any } : {}),
      ...(options.resume ? { resume: options.resume } : {}),
      ...(options.title ? { title: options.title } : {}),
      persistSession: options.persistSession,
      settingSources: [...options.settingSources] as any,
      strictMcpConfig: options.strictMcpConfig,
      permissionMode: options.permissionMode,
      permissionPrompts: options.permissionPrompts as any,
      tools: [...options.tools],
      disallowedTools: [...options.disallowedTools],
      extraArgs: { ...options.extraArgs },
      ...(Object.keys(mcpServers).length > 0 ? { mcpServers } : {}),
      ...(options.skills !== undefined ? { skills: options.skills } : {}),
      ...(options.plugins?.length ? { plugins: options.plugins.map((p) => ({ type: p.type, path: p.path })) } : {}),
      settings: options.settings as any,
      pathToClaudeCodeExecutable: options.binary.path,
      spawnClaudeCodeProcess: (spawnOpts: Parameters<typeof owned.spawn>[0]) => {
        const child = owned.spawn(spawnOpts);
        void owned.identify({ process: () => undefined } as any).catch(() => undefined);
        return child;
      },
      includePartialMessages: true,
      hooks: {
        PreToolUse: [{
          hooks: [async (hook: any, toolUseId?: string) => options.preToolUse(hook, toolUseId) as any],
        }],
      },
      canUseTool: async (name: string, args: Record<string, unknown>, info: any) =>
        options.canUseTool(name, args, { requestId: info?.requestId, toolUseID: info?.toolUseID ?? randomUUID(), signal: info?.signal }) as any,
    } as any,
  });

  return {
    binary: options.binary,
    generation: options.generation,
    [Symbol.asyncIterator]: () => (q as any)[Symbol.asyncIterator](),
    accountInfo: typeof (q as any).accountInfo === 'function' ? () => (q as any).accountInfo() : undefined,
    initializationResult: () => q.initializationResult(),
    mcpServerStatus: typeof (q as any).mcpServerStatus === 'function' ? () => (q as any).mcpServerStatus() : undefined,
    getContextUsage: typeof (q as any).getContextUsage === 'function' ? (o) => (q as any).getContextUsage(o) : undefined,
    verifyPinned: () => { owned.assertPinned(); return owned.verifyPinned(); },
    adopt: () => owned.adopt(),
    tree: () => owned.tree(),
    endOwned: () => owned.end(),
    hasConfirmedExit: () => exitConfirmed,
    identify: () => owned.identify({ process: () => undefined } as any),
    ownedProcesses: () => (exitConfirmed ? [] : owned.liveIdentities()),
    interrupt: async () => (q as any).interrupt(),
    close: async () => {
      try { (q as any).close(); } catch { /* closing */ }
      try {
        await owned.close();
        exitConfirmed = true;
      } catch {
        try {
          await owned.end();
          exitConfirmed = true;
        } catch {
          exitConfirmed = false;
        }
      }
    },
  };
}

interface ActiveClaudeTurn {
  readonly input: ProviderTurnInput;
  readonly sink: ProviderTurnSink;
  readonly turnSource: TurnSourceOrigin;
  policyCtx: ClaudePolicyContext;
  allowedTools: readonly string[];
  pluginRoots?: readonly string[];
  commandNames?: readonly string[];
  commandsOnly?: boolean;
  stagedPluginSkills?: readonly string[];
  submitted: boolean;
  stopBeforeInput?: string;
  opening?: Promise<void>;
  ending?: Promise<boolean>;
  failedLaunchExit?: boolean;
  readonly toolCalls: Map<string, { readonly name: string; readonly input: unknown }>;
  readonly checkedTools: Map<string, { readonly name: string; readonly allowed: boolean }>;
  readonly backgroundShells: Map<string, string>;
  backgroundAsked: number;
  policyFailure?: string;
  apiError?: { readonly error?: unknown; readonly text?: unknown };
  lastRateLimit?: unknown;
  streamed: boolean;
  notified: boolean;
  ownReply: boolean;
  notificationResults: number;
  accumulatedText: string;
  settled: boolean;
  resolve: (result: ProviderTurnResult) => void;
}

class ClaudeProviderSession implements ProviderSession {
  readonly sessionId: string;
  readonly provider = 'claude' as const;
  readonly lifecycle: ProviderLifecycle;
  readonly visibility: SessionOpenSpec['visibility'];
  /** Plain metadata field ONLY (Rule 3 / Requirement #6): never sets CLAUDE_CONFIG_DIR or switches accounts. */
  readonly accountIdentity?: string;
  readonly capabilities: ProviderCapabilities;

  private _nativeId?: string;
  private _lastStatusLine?: ClaudeStatusLineSnapshot;
  private _lastBinaryUsed?: ClaudeBinarySpec;
  private _lastLeftRunning: readonly string[] = [];
  private _transcriptRestored?: ClaudeTranscriptRestoreResult;
  private _spawnCount = 0;
  private closed = false;

  // Persistent multi-turn SDK query state
  private queryHandle?: ClaudeQueryHandle;
  private activeGeneration?: string;
  private inputQueue?: AsyncQueue<ClaudeSdkUserMessage>;
  private streamLoop?: Promise<void>;
  private activeLaunchFingerprint?: string;
  private activeLaunchRoute?: ClaudeAuthRoute;
  private activeLiveConfig?: ClaudeLiveDriverConfig;
  private verifiedAccount?: { readonly apiProvider?: string; readonly apiKeySource?: string; readonly tokenSource?: string };
  private initPolicyValidated = false;
  private activeTurn?: ActiveClaudeTurn;
  private turnQueue: Promise<unknown> = Promise.resolve();
  private lateWatchStop?: () => Promise<void>;

  // Interactive control callbacks (zero timeout; resolved via respondControl, never stdin writes)
  private readonly pendingControls = new Map<string, {
    readonly toolName: string;
    readonly rawArgs: Record<string, unknown>;
    readonly signal?: AbortSignal;
    readonly resolve: (result: ClaudePermissionResult) => void;
  }>();

  constructor(
    private readonly spec: SessionOpenSpec,
    private readonly basePolicyCtx: ClaudePolicyContext,
    private readonly driverOpts: ClaudeDriverOptions,
    private readonly identityRules: IdentityRules,
    private readonly cards: CardAndApprovalManager,
    baseCapabilities: ProviderCapabilities,
    private readonly onClosed: () => void,
    transcriptRestored?: ClaudeTranscriptRestoreResult,
  ) {
    this.sessionId = spec.sessionId;
    this.lifecycle = driverOpts.mode ?? 'persistent';
    this.visibility = spec.visibility;
    this.accountIdentity = spec.accountIdentity;
    this._nativeId = spec.nativeId;
    this._transcriptRestored = transcriptRestored;
    if (spec.nativeId) {
      this.identityRules.seed(spec.sessionId, {
        nativeId: spec.nativeId,
        hostTools: spec.hostTools,
        hadAcknowledgedOrUnknownTurn: true,
      });
    }
    this.capabilities = narrowCapabilities(baseCapabilities, {
      ephemeralHelperMode: true,
    });
  }

  get nativeId(): string | undefined {
    return this._nativeId;
  }

  get lastStatusLine(): ClaudeStatusLineSnapshot | undefined {
    return this._lastStatusLine;
  }

  get lastBinaryUsed(): ClaudeBinarySpec | undefined {
    return this._lastBinaryUsed;
  }

  get lastLeftRunning(): readonly string[] {
    return this._lastLeftRunning;
  }

  get transcriptRestored(): ClaudeTranscriptRestoreResult | undefined {
    return this._transcriptRestored;
  }

  get spawnCount(): number {
    return this._spawnCount;
  }

  /**
   * Aura R3: Re-evaluates the session's live permissions fresh on EVERY turn, PreToolUse, canUseTool,
   * and answer-time approval check — NEVER freezes permissions for the life of a persistent process!
   */
  private resolveLivePolicyContext(
    input?: ProviderTurnInput,
    stagedOverride?: {
      readonly stagedSkills?: readonly string[];
      readonly pluginRoots?: readonly string[];
      readonly refreshLiveConfig?: boolean;
      readonly liveConfigOverride?: ClaudeLiveDriverConfig;
    },
  ): {
    readonly ctx: ClaudePolicyContext;
    readonly allowed: readonly string[];
    readonly required: readonly string[];
    readonly disallowed: readonly string[];
    readonly extraArgs: Readonly<Record<string, null>>;
    readonly fingerprint: string;
    readonly liveConfig: ClaudeLiveDriverConfig;
  } {
    const extSpec = this.spec as ExtendedClaudeOpenSpec;
    const extInput = input as ExtendedClaudeTurnInput | undefined;
    const freshExtra = this.driverOpts.policyContextProvider?.(this.spec) ?? {};
    const turnMetaCtx = (input?.metadata?.policyContext as Partial<ClaudePolicyContext> | undefined) ?? {};
    const turnMetaConfig = input?.metadata?.config as ManagedConfig | undefined;
    const config = turnMetaConfig ?? turnMetaCtx.config ?? freshExtra.config ?? this.basePolicyCtx.config;
    const baseHostTools = turnMetaCtx.hostTools ?? freshExtra.hostTools ?? this.basePolicyCtx.hostTools ?? [];
    const hostTools = [...new Set([...baseHostTools, ...(input?.hostToolNames ?? [])])];
    // D1: Turn-scoped `context`, `images`, and `attachmentImagesLeft` come strictly from turn input — never fall back to session/open spec.
    const context = extInput?.context;
    const images = extInput?.images;
    const defaultEffort = extInput?.defaultEffort ?? turnMetaCtx.defaultEffort ?? freshExtra.defaultEffort ?? extSpec.defaultEffort ?? this.basePolicyCtx.defaultEffort;
    const userSkills = extInput?.userSkills ?? turnMetaCtx.userSkills ?? freshExtra.userSkills ?? extSpec.userSkills ?? this.basePolicyCtx.userSkills;
    const stagedSkills = stagedOverride?.stagedSkills !== undefined
      ? stagedOverride.stagedSkills
      : (extInput?.stagedSkills ?? turnMetaCtx.stagedSkills ?? freshExtra.stagedSkills ?? extSpec.stagedSkills ?? this.basePolicyCtx.stagedSkills);
    const attachmentImagesLeft = extInput?.attachmentImagesLeft;
    const vaultWritePath = extInput?.vaultWrite?.path ?? turnMetaCtx.vaultWritePath ?? freshExtra.vaultWritePath ?? extSpec.vaultWrite?.path ?? this.basePolicyCtx.vaultWritePath;
    const ctx: ClaudePolicyContext = {
      ...omitTurnScopedInputs(this.basePolicyCtx),
      ...omitTurnScopedInputs(freshExtra),
      ...omitTurnScopedInputs(turnMetaCtx),
      config,
      hostTools,
      ...(context !== undefined ? { context } : {}),
      ...(images !== undefined ? { images } : {}),
      ...(defaultEffort !== undefined ? { defaultEffort } : {}),
      ...(userSkills !== undefined ? { userSkills } : {}),
      ...(stagedSkills !== undefined ? { stagedSkills } : {}),
      ...(attachmentImagesLeft !== undefined ? { attachmentImagesLeft } : {}),
      ...(vaultWritePath !== undefined ? { vaultWritePath } : {}),
    };
    const open = claudeRunsOpen(ctx.config);
    const { allowed, required, disallowed } = claudeBuildTools(ctx.config, ctx.hostTools, true);
    const chrome = claudeChrome(ctx.config.grants);
    const customized = claudeCustomized(ctx.config.grants ?? []);
    const granted = [...(ctx.config.mcp ?? []), ...(ctx.config.mcpRead ?? [])];
    const namedMcp = granted.length > 0 || Boolean(ctx.contextServer);
    const extraArgs = claudeLaunchFlags({ trusted: open, chrome, customized, namedMcp, profile: true });
    const fullDisallowed = [
      ...disallowed,
      ...(!open && !ctx.hostTools?.length && !granted.length && !chrome && !ctx.contextServer ? ['mcp__*'] : []),
    ];
    const liveConfig = stagedOverride?.liveConfigOverride
      ? stagedOverride.liveConfigOverride
      : stagedOverride?.refreshLiveConfig || !this.activeLiveConfig
        ? resolveLiveClaudeConfig(this.driverOpts)
        : this.activeLiveConfig;
    if (stagedOverride?.liveConfigOverride || stagedOverride?.refreshLiveConfig) {
      this.activeLiveConfig = liveConfig;
    }
    const fingerprint = computeClaudeLaunchFingerprint(ctx, allowed, fullDisallowed, extraArgs, stagedOverride?.pluginRoots, liveConfig, claudeHostToolSpecsOf(input?.metadata));
    return { ctx, allowed, required, disallowed: fullDisallowed, extraArgs, fingerprint, liveConfig };
  }

  async dispatchTurn(input: ProviderTurnInput, sink: ProviderTurnSink): Promise<ProviderTurnResult> {
    if (this.closed) {
      return {
        operationId: input.operationId,
        state: 'failed',
        error: 'Claude session is closed.',
        executionEnded: true,
        resourceState: 'resources_released',
      };
    }

    const run = this.turnQueue.then(() => this.executeTurn(input, sink));
    this.turnQueue = run.catch(() => undefined);
    return run;
  }

  private async executeTurn(input: ProviderTurnInput, sink: ProviderTurnSink): Promise<ProviderTurnResult> {
    const turnSource = (input.metadata?.turnSource as TurnSourceOrigin | undefined) ?? 'user';
    // Aura R3: Re-read permissions FRESH on every turn; await async driver config once at turn start so cold binary
    // caches warm off-thread and mid-turn hook callbacks reuse `activeLiveConfig` without invoking `where.exe` mid-turn.
    const freshLiveConfig = await resolveLiveClaudeConfigAsync(this.driverOpts);
    if (this.closed) {
      return { operationId: input.operationId, state: 'failed', error: 'Claude session is closed.', executionEnded: true, resourceState: 'resources_released' };
    }
    const live = this.resolveLivePolicyContext(input, { refreshLiveConfig: true, liveConfigOverride: freshLiveConfig });

    const turnState: ActiveClaudeTurn = {
      input,
      sink,
      turnSource,
      policyCtx: live.ctx,
      allowedTools: live.allowed,
      submitted: false,
      toolCalls: new Map(),
      checkedTools: new Map(),
      backgroundShells: new Map(),
      backgroundAsked: 0,
      streamed: false,
      notified: false,
      ownReply: false,
      notificationResults: 0,
      accumulatedText: '',
      settled: false,
      resolve: () => undefined,
    };

    const donePromise = new Promise<ProviderTurnResult>((resolve) => {
      turnState.resolve = (result) => {
        if (turnState.settled) return;
        turnState.settled = true;
        resolve(result);
      };
    });

    this.activeTurn = turnState;

    try {
      // Stage only granted customizations. A changed copy or enabled plugin set must reopen
      // a persistent query before input, preserving the native conversation.
      const grants = live.ctx.config.grants ?? [], profile = live.liveConfig.profile;
      const roots: string[] = [];
      let stagedSkills = live.ctx.stagedSkills;
      if (profile && grants.includes('skills')) {
        const discovered = claudeUserSkillNames(profile.home);
        const narrowed = live.ctx.userSkills?.(discovered) ?? discovered;
        const copy = claudeUserSkillsCopy(profile.home, profile.tempDir, narrowed);
        if (copy.problem) throw coded(copy.problem, 'UNAVAILABLE');
        if (copy.root) roots.push(copy.root);
        turnState.stagedPluginSkills = copy.skills;
      } else if (live.ctx.userSkills && stagedSkills?.length) {
        stagedSkills = live.ctx.userSkills([...stagedSkills]);
      }
      if (profile && grants.includes('commands')) {
        const copy = claudeUserCommandsCopy(profile.home, profile.tempDir);
        if (copy.problem) throw coded(copy.problem, 'UNAVAILABLE');
        if (copy.root) {
          roots.push(copy.root);
          turnState.commandNames = claudeUserCommandNames(copy.root);
        }
      }
      if (grants.includes('commands') && !grants.includes('plugins') && !grants.includes('skills')) {
        turnState.commandsOnly = true;
        const typed = claudeTypedCommand(input.text);
        if (typed && !turnState.commandNames?.includes(typed)) throw coded(
          `/${typed} is not one of your slash commands. Use /${CLAUDE_USER_COMMANDS_PLUGIN}:<name>. No message was sent.`, 'FORBIDDEN',
        );
      }
      if (profile && grants.includes('plugins')) roots.push(...installedClaudePlugins(profile.home, live.ctx.cwd));
      turnState.pluginRoots = roots;
      const effectiveLive = roots.length || stagedSkills !== live.ctx.stagedSkills
        ? this.resolveLivePolicyContext(input, { stagedSkills, pluginRoots: roots })
        : live;
      turnState.policyCtx = effectiveLive.ctx;
      turnState.allowedTools = effectiveLive.allowed;

      // Phase 0: ensure query handle is open; if CLI-level flags/tools/MCPs/skills/defaultEffort changed since last turn (Aura R3),
      // tear down the stale persistent process and respawn cleanly (resuming `this._nativeId`)!
      const cliPolicyChanged = Boolean(this.queryHandle) && this.activeLaunchFingerprint !== effectiveLive.fingerprint;
      turnState.opening = (async () => {
        if (!this.queryHandle || this.lifecycle === 'per-turn' || cliPolicyChanged) {
          if (cliPolicyChanged) await this.teardownQuery();
          await this.ensureQueryReady(effectiveLive, turnState);
        }
        await this.queryHandle?.verifyPinned?.();
      })();
      await turnState.opening;
      // Quit may have started before the SDK returned its handle. Only the caller joining that handle
      // can say how it exited. Never enqueue a message or race it with the cooperative stop result.
      if (turnState.ending) return await donePromise;
      // An interrupt can arrive during launch, account verification, or a policy-driven
      // restart. No SDK interrupt can retract input that hasn't been queued yet.
      if (turnState.settled) return await donePromise;
      if (turnState.stopBeforeInput !== undefined) {
        turnState.resolve({
          operationId: input.operationId, state: 'interrupted', error: turnState.stopBeforeInput,
          executionEnded: true, resourceState: this.queryHandle ? 'release_pending' : 'release_unconfirmed',
        });
        return await donePromise;
      }

      // Phase 1: push user message into persistent input queue (D1: strictly turn-scoped context & images, never open-spec fallback).
      const extInput = input as ExtendedClaudeTurnInput;
      const text = [extInput.context?.text, input.text].filter(Boolean).join('\n\n');
      const directImages = (extInput.images ?? []).map((file) => ({
        path: file,
        mimeType: (file.toLowerCase().endsWith('.png')
          ? 'image/png'
          : file.toLowerCase().endsWith('.webp')
            ? 'image/webp'
            : 'image/jpeg') as 'image/png' | 'image/jpeg' | 'image/webp',
      }));
      const pictures = [...directImages, ...(input.attachmentImages ?? [])].slice(0, 4);
      const content = pictures.length > 0
        ? [
          { type: 'text', text },
          ...pictures.map((img) => ({
            type: 'image',
            source: {
              type: 'base64',
              media_type: img.mimeType,
              data: fs.existsSync(img.path) ? fs.readFileSync(img.path).toString('base64') : '',
            },
          })),
        ]
        : text;

      turnState.submitted = true;
      this.inputQueue!.push({
        type: 'user',
        message: { role: 'user', content },
        parent_tool_use_id: null,
        session_id: this._nativeId ?? '',
        uuid: input.operationId,
      });

      const result = await donePromise;
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (turnState.ending) return await donePromise;
      const postWrite = turnState.submitted;
      if (postWrite) {
        this.identityRules.markTurnCommitted(this.sessionId, 'unknown');
      }
      const result: ProviderTurnResult = postWrite
        ? {
          operationId: input.operationId,
          state: 'unknown',
          error: message,
          executionEnded: false,
          resourceState: 'release_unconfirmed',
        }
        : {
          operationId: input.operationId,
          state: 'failed',
          error: message,
          executionEnded: true,
          resourceState: turnState.failedLaunchExit ? 'resources_released' : this.queryHandle ? 'release_pending' : 'release_unconfirmed',
        };
      turnState.resolve(result);
      return result;
    } finally {
      if (this.activeTurn === turnState) {
        this.activeTurn = undefined;
        this.activeLiveConfig = undefined;
      }
      this.cards.cancelForTurn(input.operationId, 'turn_ended', this.sessionId);
      if (this.lifecycle === 'per-turn') {
        await this.teardownQuery();
      }
    }
  }

  private async ensureQueryReady(
    live: {
      readonly ctx: ClaudePolicyContext;
      readonly allowed: readonly string[];
      readonly required: readonly string[];
      readonly disallowed: readonly string[];
      readonly extraArgs: Readonly<Record<string, null>>;
      readonly fingerprint: string;
      readonly liveConfig: ClaudeLiveDriverConfig;
    },
    turn: ActiveClaudeTurn,
  ): Promise<void> {
    if (this.lifecycle === 'per-turn' && this.queryHandle) {
      await this.teardownQuery();
    }
    const { ctx, allowed, disallowed, extraArgs, fingerprint, liveConfig } = live;
    const route = ctx.route ?? liveConfig.route;
    if (!route) {
      throw coded(CLAUDE_ROUTE_REQUIRED_ERROR, 'FORBIDDEN');
    }

    // C12: If transcript restore inputs were supplied dynamically before resuming a native Claude session, restore now.
    if (this._nativeId && ctx.transcriptRestore && !this._transcriptRestored?.restored) {
      this._transcriptRestored = applyClaudeTranscriptRestore(ctx.transcriptRestore);
    }

    // Fail closed (the owner, 2026-12-10): the turn runs the one Claude Code the app is
    // configured with (or, with nothing configured, the one it discovered) and nothing else. No bundled Agent SDK build in
    // its place, since that build signs in with whatever account the machine holds; any `bundledBinary` a caller still
    // passes is ignored. The app's resolvers always hand over a binary (a refusal when none can be used); a driver built
    // with none holds a bare placeholder that a real launch refuses below, so nothing is looked up on PATH.
    const installed: ClaudeBinarySpec = liveConfig.installedBinary ?? { kind: 'installed', path: 'claude', label: 'Claude Code (none resolved)' };
    const profile = liveConfig.profile;
    const problem = installed.unavailableReason ?? (installed.needsShell ? claudeSkipReason(toResolvedClaudeBinary(installed)) : undefined);
    if (problem) {
      throw coded(problem, 'UNAVAILABLE');
    }
    const open = claudeRunsOpen(ctx.config);
    const granted = [...(ctx.config.mcp ?? []), ...(ctx.config.mcpRead ?? [])];

    // Build explicit allowlisted child env via v1's env builders (NEVER inherit raw `process.env`, fails closed without route!).
    const childEnv = buildClaudeChildEnv(this.driverOpts.env, route, profile);

    const tryStart = async (binary: ClaudeBinarySpec): Promise<void> => {
      const binaryProblem = binary.unavailableReason ?? (binary.needsShell ? claudeSkipReason(toResolvedClaudeBinary(binary)) : undefined);
      if (binaryProblem) {
        throw coded(binaryProblem, 'UNAVAILABLE');
      }
      // A real launch (no injected stand-in factory) starts only a resolved, absolute path: before the sign-in check or
      // the query runs anything, a bare name is refused rather than found on PATH.
      if (!this.driverOpts.queryFactory && !path.isAbsolute(binary.path)) {
        throw coded(claudeNotFoundReason(undefined), 'UNAVAILABLE');
      }
      let binaryPinCheck: (() => void) | undefined;
      if (this.driverOpts.binaryVerifier) {
        const verified = await this.driverOpts.binaryVerifier(binary, ctx.cwd, childEnv);
        binaryPinCheck = verified.verify;
      }

      // Subscription chooser sign-in verification (matching v1 `claude.ts:1106-1109`).
      if (route.credential === 'subscription-oauth' && 'selection' in route && profile) {
        if (this.driverOpts.subscriptionSignInVerifier) {
          await this.driverOpts.subscriptionSignInVerifier(binary, this.driverOpts.env ?? process.env, profile);
        } else if (!this.driverOpts.queryFactory) {
          await verifyClaudeSubscriptionSignIn(toResolvedClaudeBinary(binary), this.driverOpts.env ?? process.env, profile);
        }
      }

      const refusedFlags = new Set<string>();
      const generation = randomUUID();
      const grants = (ctx.config.grants ?? []) as readonly string[];
      const launchOptions: ClaudeQueryLaunchOptions = {
        binary,
        cwd: ctx.cwd,
        env: childEnv,
        generation,
        custodyActionId: turn.input.operationId,
        ...(profile?.executableSha256 ? { expectedSha256: profile.executableSha256 } : {}),
        ...(ctx.config.model ? { model: ctx.config.model } : {}),
        ...(ctx.config.effort ? { effort: ctx.config.effort } : {}),
        ...(this._nativeId ? { resume: this._nativeId } : {}),
        // Fix C8: pass Turn-1 title so SDK does not bill an extra title-generation LLM call.
        ...(this.spec.title && !this._nativeId ? { title: this.spec.title.slice(0, 200) } : {}),
        persistSession: this.visibility === 'durable',
        settingSources: [],
        strictMcpConfig: true,
        permissionMode: 'default',
        permissionPrompts: 'host',
        tools: allowed,
        disallowedTools: disallowed,
        extraArgs,
        ...(ctx.mcpServers || ctx.contextServer ? { mcpServers: { ...(ctx.mcpServers ?? {}), ...(ctx.contextServer ? { agentic_context: ctx.contextServer } : {}) } } : {}),
        ...(turn.pluginRoots?.length ? { plugins: turn.pluginRoots.map(path => ({ type: 'local' as const, path })) } : {}),
        skills: grants.includes('skills') || grants.includes('plugins') ? 'all' : turn.commandNames ?? [],
        ...(claudeHostToolSpecsOf(turn.input.metadata) ? { hostToolSpecs: claudeHostToolSpecsOf(turn.input.metadata) } : {}),
        hostToolInvoker: async (toolName, args, callId) => {
          const current = this.activeTurn;
          if (!current || current.policyFailure || !this.initPolicyValidated) {
            return { callId, success: false, text: 'This managed turn is stopping; the host tool was not run.' };
          }
          // Aura R3: re-check live host tool grant before invoking.
          const currentLive = this.resolveLivePolicyContext(current.input);
          if (!currentLive.ctx.hostTools?.includes(toolName)) {
            return { callId, success: false, text: `Host tool '${toolName}' is not granted for this turn.` };
          }
          if (!current.sink.invokeHostTool) {
            return { callId, success: false, text: 'Host tool callback is not attached on this session.' };
          }
          return current.sink.invokeHostTool({ callId, toolName, input: args, nativeTurnId: current.input.operationId });
        },
        settings: {
          syncClaudeAiPlugins: false,
          syncClaudeAiSkills: false,
          disableClaudeAiConnectors: true,
          disableSkillShellExecution: true,
          ...(turn.commandsOnly ? { disableBundledSkills: true } : {}),
          // v1 `claude.ts:1077`: when config.effort is unset, pass the owner's defaultEffort via settings.effortLevel.
          ...(!ctx.config.effort && ctx.defaultEffort ? { effortLevel: ctx.defaultEffort } : {}),
        },
        // Aura R3: NEVER bind stale launch-time ctx/allowed; evaluate live permissions fresh on every callback!
        preToolUse: async (hook, toolUseId) => this.handlePreToolUse(hook, toolUseId),
        canUseTool: async (name, args, info) => this.handleCanUseTool(name, args, info),
        onStderrLine: (line) => {
          const cmdLine = claudeCommandLine(launchOptions);
          for (const flag of refusedOptions(line, cmdLine)) refusedFlags.add(flag);
        },
      };

      // Fix C5: dynamic `--help` CLI contract check (never version-pinned!).
      const cmdLine = claudeCommandLine(launchOptions);
      if (this.driverOpts.cliChecker) {
        const checked = await this.driverOpts.cliChecker(binary, cmdLine, open);
        if (checked.checks) {
          checkCommandLine('Claude Code', checked.checks, cmdLine, CLAUDE_V3_CONTRACT, open);
          const summary = reportedChecks(checked.checks);
          if (checked.turnCheck.notices.length > 0) {
            turn.sink.emit({ kind: 'diagnostic', level: 'warn', text: `Claude CLI notices (${summary.result}): ${checked.turnCheck.notices.join(', ')}` });
          }
        }
      }

      const queue = new AsyncQueue<ClaudeSdkUserMessage>();
      const factory = this.driverOpts.queryFactory ?? createDefaultClaudeQuery;
      let handle: ClaudeQueryHandle;
      try {
        handle = await factory(queue, launchOptions);
      } catch (err) {
        if (refusedFlags.size > 0) {
          throw Object.assign(
            new Error(`Claude binary refused flags before input: ${[...refusedFlags].join(', ')}`),
            { code: 'CLI_DRIVE_REFUSED', preInputFallbackEligible: true, cause: err },
          );
        }
        throw err;
      }

      // Fault 8: Route & account verification via v1 `verifyClaudeAccount` ALWAYS runs fail-closed before accepting input!
      try {
        if (typeof handle.accountInfo !== 'function') {
          throw coded('Claude handle does not expose accountInfo to verify the configured route. Nothing was sent.', 'FORBIDDEN');
        }
        const account = await handle.accountInfo();
        verifyClaudeAccount(account as Parameters<typeof verifyClaudeAccount>[0], route);
        binaryPinCheck?.();
        // The SDK exposes its command list during initialization, before it consumes
        // queued input. Never submit a turn on a partial or unexpected command load.
        if (turn.commandNames?.length || turn.stagedPluginSkills?.length || (turn.commandsOnly && profile)) {
          const commands = (await handle.initializationResult?.())?.commands;
          if (!Array.isArray(commands)) throw coded('Claude could not confirm the commands it loaded. No message was sent.', 'UNAVAILABLE');
          const names = new Set(commands.map(c => c.name));
          const missing = turn.stagedPluginSkills?.filter(skill => !names.has(claudeExpectedSkillName(skill)));
          if (missing?.length) throw coded(`Your skills did not load for this turn (${missing.join(', ')}). No message was sent.`, 'UNAVAILABLE');
          if (turn.commandNames?.some(name => !names.has(name))) throw coded('Your slash commands did not load for this turn. No message was sent.', 'UNAVAILABLE');
          if (turn.commandsOnly && commands.some(c => !c.builtin && !turn.commandNames?.includes(c.name))) {
            throw coded('Claude reported unexpected commands. No message was sent.', 'FORBIDDEN');
          }
        }
        this.verifiedAccount = account;
      } catch (verifyErr) {
        queue.close();
        try { await handle.close(); turn.failedLaunchExit = handle.hasConfirmedExit?.() === true; }
        catch { turn.failedLaunchExit = false; }
        throw verifyErr;
      }

      this._spawnCount += 1;
      this._lastBinaryUsed = binary;
      this.queryHandle = handle;
      this.activeGeneration = handle.generation ?? generation;
      this.inputQueue = queue;
      this.activeLaunchFingerprint = fingerprint;
      this.activeLaunchRoute = route;
      this.initPolicyValidated = false;

      // Fix C4: MCP readiness check before input (Trusted ToolSearch waits only for Lattice Aspect's own servers & watches late named servers asynchronously).
      if (turn.ending) return;
      if (typeof handle.mcpServerStatus === 'function') {
        try { await this.verifyAndWatchMcpServers(handle, ctx, turn, open, granted); }
        catch (error) {
          // A failed MCP check cannot leave a reusable, half-initialized query for the next turn.
          turn.failedLaunchExit = await this.teardownQuery();
          throw error;
        }
      }
      if (turn.ending) return;

      // Capture exact custody process identity (`{ pid, createdAt, executable }`) before Turn 1 finishes so
      // `ManagedSessions.ownProcesses` recognizes V3's persistent Claude Code child on subsequent turns.
      if (typeof handle.identify === 'function') {
        await Promise.resolve(handle.identify()).catch(() => undefined);
      }

      this.streamLoop = this.pumpMessages(handle);
    };

    // No second attempt on another build (2026-12-10): a failure before input is the turn's failure, said as it is.
    await tryStart(installed);
  }

  private async verifyAndWatchMcpServers(
    handle: ClaudeQueryHandle,
    ctx: ClaudePolicyContext,
    turn: ActiveClaudeTurn,
    open: boolean,
    granted: readonly string[],
  ): Promise<void> {
    const holdNamed = claudeHoldsForNamedMcp(ctx.config);
    const waitsFor = (name: string) => name === CLAUDE_HOST_SERVER || name === 'agentic_context' || (holdNamed && granted.includes(name));
    const waitMs = this.driverOpts.namedMcpWaitMs ?? NAMED_MCP_WAIT_DEFAULT_MS;
    const pollMs = this.driverOpts.lateMcpPollMs ?? LATE_MCP_POLL_DEFAULT_MS;

    let servers = await handle.mcpServerStatus!();
    const start = Date.now();
    while (Date.now() - start < waitMs && servers.some((s) => waitsFor(s.name) && s.status === 'pending')) {
      await new Promise((r) => setTimeout(r, Math.min(50, pollMs)));
      servers = await handle.mcpServerStatus!();
    }

    if (ctx.hostTools?.length && !servers.some((s) => s.name === CLAUDE_HOST_SERVER && s.status === 'connected')) {
      throw Object.assign(new Error('Lattice Aspect host tools MCP server did not connect before input.'), { code: 'FORBIDDEN' });
    }
    if (ctx.contextServer && !servers.some((s) => s.name === 'agentic_context' && s.status === 'connected')) {
      throw Object.assign(new Error('Context bridge MCP server did not connect before input.'), { code: 'FORBIDDEN' });
    }

    if (!holdNamed) {
      const pendingLate = servers.filter((s) => granted.includes(s.name) && s.status === 'pending').map((s) => s.name);
      if (pendingLate.length > 0) {
        this.startLateMcpWatch(handle, pendingLate, pollMs, waitMs);
      }
    }
    void open;
    void turn;
  }

  private startLateMcpWatch(handle: ClaudeQueryHandle, names: readonly string[], pollMs: number, maxWaitMs: number): void {
    let stopped = false;
    const waiting = new Set(names);
    const startedAt = Date.now();
    const run = (async () => {
      while (!stopped && !this.closed && waiting.size > 0 && Date.now() - startedAt < maxWaitMs) {
        await new Promise((r) => setTimeout(r, pollMs));
        if (stopped || this.closed) break;
        const status = await handle.mcpServerStatus?.().catch(() => undefined);
        if (!Array.isArray(status)) break;
        for (const name of [...waiting]) {
          const entry = status.find((s) => s.name === name);
          if (!entry || entry.status === 'pending') continue;
          waiting.delete(name);
          this.activeTurn?.sink.emit({
            kind: 'diagnostic',
            level: entry.status === 'connected' ? 'info' : 'warn',
            text: `Late MCP server ${name} reached status '${entry.status}' (${Date.now() - startedAt} ms after open).`,
          });
        }
      }
    })().catch(() => undefined);

    this.lateWatchStop = async () => {
      stopped = true;
      await run;
    };
  }

  private async handlePreToolUse(
    hook: ClaudePreToolUseHookInput,
    toolUseId?: string,
  ): Promise<ClaudePreToolUseHookOutput> {
    if (hook.hook_event_name !== 'PreToolUse') return {};
    const turn = this.activeTurn;
    const input = (hook.tool_input ?? {}) as Record<string, unknown>;
    const id = toolUseId ?? hook.tool_use_id;

    // Aura R3: read live permissions fresh on every PreToolUse callback!
    const live = this.resolveLivePolicyContext(turn?.input);
    const ctx = live.ctx;
    const allowedTools = live.allowed;
    const v1Spec = toV1ClaudeRuntimeSpec(ctx, turn?.input.operationId);

    let denyReason: string | undefined;
    if (!turn || turn.policyFailure) {
      denyReason = 'This managed turn is stopping; no further tool use is permitted.';
    } else if (!this.initPolicyValidated) {
      denyReason = 'Native initialization policy has not been validated; tool use is refused.';
    } else if ((SHELL_TOOLS as readonly string[]).includes(hook.tool_name) && input.run_in_background === true && turn.backgroundAsked === 0 && ctx.keptRoom) {
      const resolvedRoom = await Promise.resolve(ctx.keptRoom()).catch(() => ({ conversation: 0, all: 0 }));
      denyReason = keptRoomProblem(
        { keptRoom: () => ({ conversation: Number(resolvedRoom.conversation), all: Number(resolvedRoom.all) }) },
        hook.tool_name,
        input,
        turn.backgroundAsked,
      );
    } else {
      denyReason = keptRoomProblem(v1Spec, hook.tool_name, input, turn.backgroundAsked);
    }

    const evalRes = denyReason
      ? { decision: 'deny' as const, reason: denyReason }
      : evaluateClaudeToolPolicy(ctx, allowedTools, hook.tool_name, input, {
        commandNames: turn?.commandNames,
        turnSource: turn?.turnSource,
        cards: this.cards,
        actionId: turn?.input.operationId,
      });

    if (evalRes.decision !== 'deny' && turn && (SHELL_TOOLS as readonly string[]).includes(hook.tool_name) && input.run_in_background === true) {
      turn.backgroundAsked += 1;
    }

    if (turn && id) {
      const prev = turn.checkedTools.get(id);
      turn.checkedTools.set(id, {
        name: hook.tool_name,
        allowed: evalRes.decision !== 'deny' && prev?.allowed !== false,
      });
    }

    if (evalRes.decision === 'deny') {
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: evalRes.reason ?? 'Tool call refused by Lattice Aspect policy.',
        },
      };
    }

    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        updatedInput: evalRes.updatedInput ?? input,
        permissionDecision: evalRes.decision,
        permissionDecisionReason: evalRes.decision === 'allow'
          ? 'Inside this agent\'s checked scope and approvals.'
          : 'This agent\'s approvals require human confirmation for this call.',
      },
    };
  }

  private async handleCanUseTool(
    name: string,
    args: Record<string, unknown>,
    info: { readonly requestId?: string; readonly toolUseID: string; readonly signal?: AbortSignal },
  ): Promise<ClaudePermissionResult> {
    const turn = this.activeTurn;
    if (!turn || turn.policyFailure || !this.initPolicyValidated) {
      return { behavior: 'deny', message: 'This managed turn is stopping or its native policy is not yet validated.', interrupt: true };
    }

    // Aura R3: evaluate fresh live policy on every canUseTool callback!
    const live = this.resolveLivePolicyContext(turn.input);
    const ctx = live.ctx;
    const evalRes = evaluateClaudeToolPolicy(ctx, live.allowed, name, args, {
      commandNames: turn.commandNames,
      turnSource: turn.turnSource,
      cards: this.cards,
      actionId: turn.input.operationId,
    });
    if (evalRes.decision === 'deny') {
      return { behavior: 'deny', message: evalRes.reason ?? 'Tool call refused by policy.' };
    }

    const isQuestion = name === 'AskUserQuestion';
    // The SDK's id belongs to this callback only. Other processes can reuse it.
    const requestId = randomUUID();
    const questions: RuntimeQuestion[] = isQuestion && Array.isArray(args.questions)
      ? args.questions.slice(0, 12).map((q: any, idx: number) => ({
        id: String(idx),
        question: String(q.question ?? ''),
        options: Array.isArray(q.options) ? q.options.map((o: any) => String(o.label ?? o)) : [],
        multiple: q.multiSelect === true,
      }))
      : [];

    const networkLabel = effectiveNetwork(ctx.config);
    const parts = claudeRequestParts(name, args, (SHELL_TOOLS as readonly string[]).includes(name) ? networkLabel : undefined);
    const decisions: RuntimeDecision[] = isQuestion ? ['answer', 'deny', 'cancel'] : ['allow-once', 'deny', 'cancel'];

    const request: ProviderControlRequest = {
      requestId,
      sessionId: this.sessionId,
      operationId: turn.input.operationId,
      kind: isQuestion ? 'question' : 'approval',
      title: isQuestion ? 'Claude needs your input' : (SHELL_TOOLS as readonly string[]).includes(name) ? `Run this ${name} command?` : `Allow ${name}?`,
      detail: isQuestion ? questions.map((q) => q.question).join('\n') : `${name} requested approval.`,
      scope: ctx.cwd,
      decisions,
      ...(questions.length > 0 ? { questions } : {}),
      ...(parts ? { parts } : {}),
      args,
      createdAt: new Date().toISOString(),
    };

    // Zero app-imposed timeout: stays pending indefinitely until answered via respondControl or aborted.
    return new Promise<ClaudePermissionResult>((resolve) => {
      try {
        this.cards.openControl(request, (response) => this.resolvePendingControl(response));
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Could not open this request.';
        turn.sink.emit({ kind: 'diagnostic', level: 'error', text: message });
        resolve({ behavior: 'deny', message });
        return;
      }
      this.pendingControls.set(requestId, { toolName: name, rawArgs: args, signal: info.signal, resolve });

      const onAbort = () => {
        if (this.pendingControls.delete(requestId)) {
          resolve({ behavior: 'deny', message: 'Request cancelled by the runtime.' });
          turn.sink.emit({ kind: 'control_resolved', requestId, decision: 'cancel', receipt: 'aborted' });
        }
      };
      info.signal?.addEventListener('abort', onAbort, { once: true });

      turn.sink.emit({ kind: 'control_request', request });
      turn.sink.requestControl?.(request, async (response) => {
        assertControlScope(response, request.sessionId, request.operationId, requestId);
        return this.respondControl(response);
      });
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

    const turn = this.activeTurn;
    if (response.decision === 'allow-once' || response.decision === 'answer') {
      if (this.closed || !turn || turn.policyFailure || !this.initPolicyValidated || pending.signal?.aborted) {
        throw coded('The runtime request is no longer waiting.', 'STALE');
      }
      // B2 & Aura R3: Re-check permissions & canonical path identity AT ANSWER TIME before granting!
      const live = this.resolveLivePolicyContext(turn.input);
      const recheck = evaluateClaudeToolPolicy(live.ctx, live.allowed, pending.toolName, pending.rawArgs, {
        commandNames: turn.commandNames,
        turnSource: turn.turnSource,
        cards: this.cards,
        actionId: turn.input.operationId,
      });
      if (recheck.decision === 'deny') {
        const denyMsg = recheck.reason ?? 'Permission is no longer allowed at approval time.';
        this.pendingControls.delete(response.requestId);
        pending.resolve({ behavior: 'deny', message: denyMsg });
        turn.sink.emit({ kind: 'control_resolved', requestId: response.requestId, decision: 'deny', receipt: 'denied:answer-time-recheck' });
        throw coded(denyMsg, 'FORBIDDEN');
      }
      this.pendingControls.delete(response.requestId);
      const updatedInput = pending.toolName === 'AskUserQuestion' && response.answers
        ? { ...(recheck.updatedInput ?? pending.rawArgs), answers: response.answers }
        : (recheck.updatedInput ?? pending.rawArgs);
      pending.resolve({ behavior: 'allow', updatedInput });
    } else {
      this.pendingControls.delete(response.requestId);
      pending.resolve({
        behavior: 'deny',
        message: response.detail ?? `User responded with '${response.decision}'.`,
        interrupt: response.decision === 'cancel',
      });
    }
    turn?.sink.emit({ kind: 'control_resolved', requestId: response.requestId, decision: response.decision, receipt: `resolved:${response.decision}` });
    return { accepted: true, state: 'resolved' };
  }

  private async pumpMessages(handle: ClaudeQueryHandle): Promise<void> {
    try {
      for await (const m of handle) {
        if (!m || typeof m !== 'object') continue;
        const turn = this.activeTurn;
        const live = this.resolveLivePolicyContext(turn?.input);
        const ctx = live.ctx;
        const allowedTools = live.allowed;
        const open = claudeRunsOpen(ctx.config);
        const grantedMcp = [...(ctx.config.mcp ?? []), ...(ctx.config.mcpRead ?? [])];
        const chrome = claudeChrome(ctx.config.grants);
        const mcpAllowed = (serverName: string) =>
          grantedMcp.includes(serverName)
          || (chrome && serverName === CLAUDE_CHROME_SERVER)
          || (serverName === CLAUDE_HOST_SERVER && Boolean(ctx.hostTools?.length))
          || (serverName === 'agentic_context' && Boolean(ctx.contextServer));

        // Monotonic native session identity check.
        if (typeof m.session_id === 'string' && m.session_id) {
          if (this._nativeId && m.session_id !== this._nativeId) {
            await this.triggerPolicyFailure(handle, turn, 'Claude changed native session identity; continuation refused.');
            continue;
          }
          if (!this._nativeId) {
            const newId: string = m.session_id;
            this._nativeId = newId;
            this.identityRules.bindNativeId(this.sessionId, newId, { hostTools: ctx.hostTools });
            turn?.sink.identified?.(newId, { hostTools: ctx.hostTools });
          }
        }

        // LIVE-ASSUMPTION (LIVE-CHECK-2-CLAUDE): Passive `status_line` usage snapshots emitted by Claude Code / SDK
        // carry `context_window` and `cost` fields without extra OAuth/CLI probes.
        if (m.type === 'status_line' || m.type === 'statusLine' || m.statusLine) {
          const snap = extractStatusLineUsage(m.statusLine ?? m.data ?? m);
          if (snap) {
            this._lastStatusLine = snap;
            turn?.sink.emit({
              kind: 'usage',
              inputTokens: snap.inputTokens,
              outputTokens: snap.outputTokens,
              cachedTokens: snap.cachedTokens,
              ...(snap.cacheWriteTokens !== undefined ? { cacheWriteTokens: snap.cacheWriteTokens } : {}),
              costUsd: snap.costUsd,
            });
          }
          continue;
        }

        if (m.type === 'system' && m.subtype === 'init') {
          if (typeof handle.identify === 'function' && (!handle.ownedProcesses || handle.ownedProcesses().length === 0)) {
            await Promise.resolve(handle.identify()).catch(() => undefined);
          }
          this.initPolicyValidated = false;
          try {
            if (m.permissionMode && m.permissionMode !== 'default') {
              throw new Error('Claude did not confirm interactive permissions.');
            }
            const activeRoute = this.activeLaunchRoute ?? ctx.route ?? this.activeLiveConfig?.route ?? resolveLiveClaudeConfig(this.driverOpts).route;
            if (!activeRoute) {
              throw coded(CLAUDE_ROUTE_REQUIRED_ERROR, 'FORBIDDEN');
            }
            const expectedSource = activeRoute.credential === 'subscription-oauth'
              ? 'none'
              : this.verifiedAccount?.apiKeySource;
            if (m.apiKeySource !== expectedSource) {
              throw coded('Claude authentication route changed after preflight.', 'FORBIDDEN');
            }
            if (Array.isArray(m.tools)) {
              const missingReq = live.required.filter((r) => !m.tools.includes(r));
              if (!open && missingReq.length > 0) {
                throw new Error(`Claude init omitted required tools: ${missingReq.join(', ')}`);
              }
              const strayTool = m.tools.find((t: string) =>
                !allowedTools.includes(t)
                && !v1GrantedMcpServer({ config: ctx.config }, t)
                && !((RESOURCE_HELPERS as readonly string[]).includes(t) && (grantedMcp.length > 0 || Boolean(ctx.contextServer)))
                && !(ctx.contextServer && CONTEXT_BRIDGE_TOOL.test(t)),
              );
              if (!open && strayTool) {
                throw new Error(`Claude reported tool outside policy: ${strayTool}`);
              }
              // Fix C11: report task-list tool availability when planning grant is present.
              const grantTools = claudeGrantToolsOffered(ctx.config.grants ?? [], m.tools);
              if (claudeOffersNoTaskList({ grantTools }) === true) {
                turn?.sink.emit({
                  kind: 'diagnostic',
                  level: 'warn',
                  text: `Claude offered no task-list tool (${CLAUDE_TASK_LIST_TOOLS.join(', ')}).`,
                });
              }
            }
            // Fix C7 / D5: verify all staged/handed skills appear in init under v1's exact `user-skills:<name>` convention (`claude.ts:1158`).
            const reportedSkills: string[] = Array.isArray(m.skills) ? m.skills : [];
            const expectedStaged = turn?.policyCtx.stagedSkills ?? ctx.stagedSkills;
            if (expectedStaged?.length) {
              const missingSkills = expectedStaged.filter((s) => !reportedSkills.includes(claudeExpectedSkillName(s)));
              if (missingSkills.length > 0) {
                throw new Error(`Staged skills failed to load in Claude init: ${missingSkills.join(', ')}`);
              }
            }
            if (turn?.stagedPluginSkills?.length) {
              const missingPluginSkills = turn.stagedPluginSkills.filter(
                (s) => !reportedSkills.includes(claudeExpectedSkillName(s)),
              );
              if (missingPluginSkills.length > 0) {
                throw new Error(`Your skills did not load in Claude init: ${missingPluginSkills.join(', ')}`);
              }
            }
            if (!open && Array.isArray(m.plugins)) {
              const unexpectedPlugin = m.plugins.find((p: any) =>
                !(typeof p?.name === 'string' && p.path === 'builtin' && p.source === `${p.name}@builtin`)
                && !CLAUDE_BUILTIN_PLUGINS.has(p?.name)
                && !(ctx.config.grants?.includes('skills') && p?.name === CLAUDE_USER_SKILLS_PLUGIN)
                && !(ctx.config.grants?.includes('commands') && p?.name === CLAUDE_USER_COMMANDS_PLUGIN)
                && !ctx.config.grants?.includes('plugins'),
              );
              if (unexpectedPlugin) {
                throw new Error(`Unexpected Claude plugin loaded: ${String(unexpectedPlugin.name ?? 'unknown')}`);
              }
            }
            if (Array.isArray(m.mcp_servers)) {
              const strayMcp = m.mcp_servers.find((s: any) => s.status !== 'disabled' && !mcpAllowed(s.name));
              if (!open && strayMcp) {
                throw new Error(`Claude reported unexpected MCP server: ${String(strayMcp.name)}`);
              }
            }
            this.initPolicyValidated = true;
          } catch (err) {
            await this.triggerPolicyFailure(handle, turn, err instanceof Error ? err.message : String(err));
          }
          continue;
        }

        if (m.type === 'system' && m.subtype === 'compact_boundary') {
          turn?.sink.emit({
            kind: 'compacted',
            at: new Date().toISOString(),
            summary: typeof m.compact_metadata?.trigger === 'string' ? `Compacted (${m.compact_metadata.trigger})` : 'Compacted conversation history',
          });
          continue;
        }

        if (m.type === 'system' && m.subtype === 'task_notification') {
          if (turn) {
            turn.notified = true;
            turn.sink.emit({
              kind: 'diagnostic',
              level: 'info',
              text: `Claude background task ${String(m.task_id ?? '(unnamed)').slice(0, 40)} ${String(m.status ?? 'ended')}.`,
            });
          }
          continue;
        }

        if (m.type === 'rate_limit_event') {
          if (turn) turn.lastRateLimit = m.rate_limit_info;
          const snap = extractStatusLineUsage({ rate_limit_info: m.rate_limit_info });
          if (snap) this._lastStatusLine = { ...this._lastStatusLine, ...snap };
          turn?.sink.emit({ kind: 'usage' });
          continue;
        }

        if (!turn) continue;

        if (m.type === 'stream_event') {
          if (m.event?.delta?.type === 'text_delta' && typeof m.event.delta.text === 'string') {
            turn.streamed = true;
            turn.accumulatedText += m.event.delta.text;
            turn.sink.emit({ kind: 'text', text: m.event.delta.text, delta: true, itemId: m.event.message?.id });
          }
          continue;
        }

        if (m.type === 'assistant') {
          if (m.user_message_uuid === turn.input.operationId) {
            turn.ownReply = true;
            this.identityRules.markTurnCommitted(this.sessionId, 'acknowledged');
            turn.sink.acknowledged?.(turn.input.operationId);
          }
          const blocks: any[] = Array.isArray(m.message?.content) ? m.message.content : [];
          if (!turn.streamed) {
            const text = blocks.filter((b) => b.type === 'text').map((b) => String(b.text ?? '')).join('\n');
            if (text) {
              turn.accumulatedText += (turn.accumulatedText ? '\n' : '') + text;
              turn.sink.emit({ kind: 'text', text, itemId: typeof m.message?.id === 'string' ? m.message.id : undefined });
            }
          }
          if (typeof m.error === 'string' && !m.parent_tool_use_id) {
            turn.apiError = {
              error: m.error,
              text: blocks.filter((b) => b.type === 'text').map((b) => String(b.text ?? '')).join('\n'),
            };
          }
          turn.streamed = false;
          for (const block of blocks) {
            if (block.type === 'tool_use' && typeof block.id === 'string') {
              if (turn.toolCalls.size < 1000) {
                turn.toolCalls.set(block.id, { name: block.name, input: block.input });
              }
              if (
                (SHELL_TOOLS as readonly string[]).includes(block.name)
                && block.input?.run_in_background === true
                && typeof block.input.command === 'string'
                && turn.backgroundShells.size < BACKGROUND_SHELLS_CAP
              ) {
                turn.backgroundShells.set(block.id, block.input.command.slice(0, 400));
              }
              turn.sink.emit({ kind: 'tool', phase: 'call', callId: block.id, tool: block.name, args: block.input });
            }
          }
          continue;
        }

        if (m.type === 'user') {
          const blocks: any[] = Array.isArray(m.message?.content) ? m.message.content : [];
          for (const block of blocks) {
            if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
            const call = turn.toolCalls.get(block.tool_use_id);
            turn.toolCalls.delete(block.tool_use_id);
            if (block.is_error === true) turn.backgroundShells.delete(block.tool_use_id);
            const checked = turn.checkedTools.get(block.tool_use_id);
            turn.checkedTools.delete(block.tool_use_id);

            // Fix C1: post-tool verification for file tools via v1 `claudeFileResult`.
            const verdict = claudeFileResult(call?.name, checked, block.is_error === true);
            const unchecked = verdict === 'unchecked';
            const text = unchecked
              ? 'Stopped: Claude reported a file-tool result without passing PreToolUse; content dropped.'
              : verdict === 'refused-by-claude'
                ? resultTextFromContent(block.content) ?? 'Claude Code refused this call before PreToolUse.'
                : typeof block.content === 'string'
                  ? block.content
                  : 'Tool result';

            turn.sink.emit({
              kind: 'tool',
              phase: 'result',
              callId: block.tool_use_id,
              tool: call?.name ?? 'unknown',
              success: !unchecked && block.is_error !== true,
              text,
            });
            if (verdict === 'refused-by-claude') {
              turn.sink.emit({
                kind: 'diagnostic',
                level: 'info',
                text: `File tool ${call?.name ?? 'unknown'} classified as refused-by-claude (validateInput error before PreToolUse).`,
              });
            }
            if (unchecked && !turn.policyFailure) {
              await this.triggerPolicyFailure(handle, turn, CLAUDE_UNCHECKED_FILE_RESULT);
            }
          }
          continue;
        }

        if (m.type === 'result') {
          // Match v1 `claude.ts:1397`: a result MUST explicitly identify this submitted user message!
          const matchesTurn = m.user_message_uuid === turn.input.operationId
            || (Array.isArray(m.user_message_uuids) && m.user_message_uuids.includes(turn.input.operationId));

          if (!matchesTurn) {
            // Fix C9: ignore prior background task notification sub-turn results before own reply begins.
            if ((turn.notified || m.origin?.kind === 'task-notification') && !turn.ownReply && turn.notificationResults < 4) {
              turn.notificationResults += 1;
              turn.sink.emit({
                kind: 'diagnostic',
                level: 'info',
                text: 'Claude answered an earlier background-task notification sub-turn; continuing to wait for this turn\'s reply.',
              });
              continue;
            }
            this.identityRules.markTurnCommitted(this.sessionId, 'unknown');
            turn.resolve({
              operationId: turn.input.operationId,
              state: 'unknown',
              error: 'Claude result does not identify this submitted user message.',
              executionEnded: false,
              resourceState: 'release_unconfirmed',
            });
            continue;
          }

          this.identityRules.markTurnCommitted(this.sessionId, 'acknowledged');
          turn.sink.acknowledged?.(turn.input.operationId);

          const usageSnap = extractStatusLineUsage({ usage: m.usage, total_cost_usd: m.total_cost_usd });
          if (usageSnap) {
            this._lastStatusLine = { ...this._lastStatusLine, ...usageSnap };
            turn.sink.emit({
              kind: 'usage',
              inputTokens: usageSnap.inputTokens,
              outputTokens: usageSnap.outputTokens,
              cachedTokens: usageSnap.cachedTokens,
              ...(usageSnap.cacheWriteTokens !== undefined ? { cacheWriteTokens: usageSnap.cacheWriteTokens } : {}),
              costUsd: usageSnap.costUsd,
            });
          }

          const state: ProviderTurnResult['state'] = turn.policyFailure
            ? 'failed'
            : ['aborted_streaming', 'aborted_tools'].includes(m.terminal_reason)
              ? 'interrupted'
              : m.subtype !== 'success' || m.is_error === true || (m.terminal_reason && m.terminal_reason !== 'completed')
                ? 'failed'
                : 'finished';

          const signal = state === 'failed' && !turn.policyFailure
            ? claudeSignal(m, turn.apiError, turn.lastRateLimit)
            : undefined;
          if (signal) {
            turn.sink.emit({ kind: 'limit_signal', signal });
          }

          const errorText = turn.policyFailure
            ?? (Array.isArray(m.errors) && m.errors.length > 0
              ? m.errors.join('\n')
              : m.is_error === true && typeof m.result === 'string' && m.result.trim()
                ? m.result.slice(0, 2000)
                : undefined);

          // C9: On normal turn finish, adopt any escaped children into the job and hand off kept background shells.
          const leftRunning = state === 'finished' ? [...turn.backgroundShells.values()] : [];
          this._lastLeftRunning = leftRunning;
          if (leftRunning.length > 0) {
            await Promise.resolve(handle.adopt?.()).catch(() => undefined);
            turn.sink.emit({
              kind: 'diagnostic',
              level: 'info',
              text: `Claude left ${leftRunning.length} background shell(s) running for kept-process handoff.`,
            });
            const handoffFn = turn.policyCtx.onBackgroundShellHandoff ?? this.driverOpts.onBackgroundShellHandoff;
            if (handoffFn) {
              await Promise.resolve(handoffFn({
                sessionId: this.sessionId,
                operationId: turn.input.operationId,
                generation: handle.generation ?? this.activeGeneration ?? turn.input.operationId,
                cwd: turn.policyCtx.cwd,
                commands: leftRunning,
                ...(handle.tree ? { tree: handle.tree() } : {}),
              })).catch(() => undefined);
            }
          }
          turn.resolve({
            operationId: turn.input.operationId,
            state,
            nativeTurnId: turn.input.operationId,
            ...(turn.accumulatedText ? { text: turn.accumulatedText } : {}),
            ...(errorText ? { error: errorText } : {}),
            ...(signal ? { signal } : {}),
            executionEnded: true,
            resourceState: this.lifecycle === 'per-turn' && handle.hasConfirmedExit?.() ? 'resources_released' : 'release_pending',
            ...(leftRunning.length > 0 ? { leftRunning } : {}),
          });
        }
      }

      // B3: Unexpected stream end without a terminal result -> NEVER claim resources_released without exit evidence;
      // settle post-write failure as `unknown` (`executionEnded: false`).
      // Ignore streams that were intentionally torn down for respawn (when `this.queryHandle !== handle`).
      if (this.queryHandle === handle && this.activeTurn && !this.activeTurn.settled) {
        const turn = this.activeTurn;
        if (turn.submitted) {
          this.identityRules.markTurnCommitted(this.sessionId, 'unknown');
        }
        turn.resolve({
          operationId: turn.input.operationId,
          state: turn.submitted ? 'unknown' : 'failed',
          error: turn.policyFailure ?? 'Claude stream ended without a terminal result.',
          executionEnded: !turn.submitted,
          resourceState: 'release_unconfirmed',
        });
      }
    } catch (error) {
      if (this.queryHandle === handle && this.activeTurn && !this.activeTurn.settled) {
        const turn = this.activeTurn;
        if (turn.submitted) {
          this.identityRules.markTurnCommitted(this.sessionId, 'unknown');
        }
        turn.resolve({
          operationId: turn.input.operationId,
          state: turn.submitted ? 'unknown' : 'failed',
          error: turn.policyFailure ?? (error instanceof Error ? error.message : String(error)),
          executionEnded: !turn.submitted,
          resourceState: 'release_unconfirmed',
        });
      }
    } finally {
      if (this.queryHandle === handle) {
        this.queryHandle = undefined;
        this.activeLaunchFingerprint = undefined;
        this.activeLaunchRoute = undefined;
      }
    }
  }

  private async triggerPolicyFailure(handle: ClaudeQueryHandle, turn: ActiveClaudeTurn | undefined, reason: string): Promise<void> {
    if (!turn) return;
    turn.policyFailure = reason;
    turn.sink.emit({ kind: 'diagnostic', level: 'error', text: reason });
    for (const [reqId, pending] of this.pendingControls) {
      pending.resolve({ behavior: 'deny', message: reason, interrupt: true });
      this.pendingControls.delete(reqId);
    }
    try {
      await handle.interrupt();
    } catch {
      turn.resolve({
        operationId: turn.input.operationId,
        state: turn.submitted ? 'unknown' : 'failed',
        error: reason,
        executionEnded: !turn.submitted,
        resourceState: 'release_unconfirmed',
      });
    }
  }

  async cancelTurn(
    operationId: string,
    opts?: { readonly cooperative?: boolean; readonly reason?: string },
  ): Promise<CancelTurnResult> {
    const cooperative = opts?.cooperative !== false;
    const turn = this.activeTurn;
    if (!turn || turn.input.operationId !== operationId) {
      return {
        cancelled: false,
        cooperative,
        executionEnded: false,
        resourcesReleased: false,
        detail: `No active Claude turn matches operation '${operationId}'.`,
      };
    }

    for (const [reqId, pending] of this.pendingControls) {
      pending.resolve({ behavior: 'deny', message: opts?.reason ?? 'Turn cancelled.', interrupt: true });
      this.pendingControls.delete(reqId);
    }
    this.cards.cancelForTurn(operationId, opts?.reason ?? 'cancelled', this.sessionId);

    if (cooperative && !turn.submitted) {
      // Let the launch finish its ownership checks before publishing a terminal result.
      turn.stopBeforeInput = opts?.reason ?? 'Stopped before submitting input to Claude.';
      return {
        cancelled: true, cooperative: true, executionEnded: false, resourcesReleased: false,
        detail: 'Stop requested before Claude input. Waiting for the launch checks to finish.',
      };
    }
    if (cooperative && this.queryHandle) {
      try {
        await this.queryHandle.interrupt();
        return {
          cancelled: true,
          cooperative: true,
          executionEnded: turn.settled,
          resourcesReleased: false,
          detail: 'Claude interrupt sent; persistent session retained.',
        };
      } catch (err) {
        return {
          cancelled: false,
          cooperative: true,
          executionEnded: false,
          resourcesReleased: false,
          detail: err instanceof Error ? err.message : String(err),
        };
      }
    }

    const confirmedExit = await this.endTurnQuery(turn);
    turn.resolve({
      operationId,
      state: 'interrupted',
      ...(!turn.submitted && confirmedExit ? { inputNotSubmitted: true as const } : {}),
      error: opts?.reason ?? 'Forced stop.',
      executionEnded: confirmedExit || !turn.submitted,
      resourceState: confirmedExit ? 'resources_released' : 'release_unconfirmed',
    });
    return {
      cancelled: true,
      cooperative: false,
      executionEnded: confirmedExit || !turn.submitted,
      resourcesReleased: confirmedExit,
      detail: confirmedExit ? 'Claude query process closed and exit confirmed.' : 'Claude query close requested; exit unconfirmed.',
    };
  }

  /** Forced Stop and session close must join one shutdown, including any query still being opened. */
  private endTurnQuery(turn: ActiveClaudeTurn): Promise<boolean> {
    return turn.ending ??= (async () => {
      await turn.opening?.catch(() => undefined);
      if (turn.failedLaunchExit !== undefined) return turn.failedLaunchExit;
      return this.teardownQuery();
    })();
  }

  private async teardownQuery(): Promise<boolean> {
    await this.lateWatchStop?.().catch(() => undefined);
    this.lateWatchStop = undefined;
    for (const [reqId, pending] of this.pendingControls) {
      pending.resolve({ behavior: 'deny', message: 'Claude session closed.', interrupt: true });
      this.pendingControls.delete(reqId);
    }
    this.inputQueue?.close();
    this.inputQueue = undefined;
    const handle = this.queryHandle;
    this.queryHandle = undefined;
    this.activeLaunchFingerprint = undefined;
    this.activeLaunchRoute = undefined;
    let confirmedExit = false;
    if (handle) {
      try {
        await handle.close();
        confirmedExit = handle.hasConfirmedExit ? handle.hasConfirmedExit() : false;
      } catch {
        confirmedExit = false;
      }
    }
    await this.streamLoop?.catch(() => undefined);
    this.streamLoop = undefined;
    this.initPolicyValidated = false;
    return confirmedExit;
  }

  async renameTitle(_title: string): Promise<{ readonly synced: boolean; readonly title: string }> {
    throw unsupportedClaudeCapability('nativeTitleSync', 'Claude Agent SDK Query exposes no mid-session rename control; Turn-1 title is passed at launch and ~/.claude transcripts are never mutated directly outside desktop handoff locks.');
  }

  async fork(_opts: { readonly newSessionId: string; readonly title?: string }): Promise<ProviderSession> {
    throw unsupportedClaudeCapability('fork', 'v1 does not fork Claude sessions and SDK forkSession writes directly to ~/.claude without custody/handoff locking.');
  }

  async rewind(_opts: { readonly toTurnId?: string; readonly steps?: number }): Promise<{ readonly rewound: boolean; readonly nativeId?: string }> {
    throw unsupportedClaudeCapability('rewind', 'v1 does not rewind Claude turns and SDK rewindFiles requires enableFileCheckpointing and only rewinds tracked files.');
  }

  async compact(_opts?: { readonly instructions?: string }): Promise<{ readonly compacted: boolean; readonly summary?: string }> {
    throw unsupportedClaudeCapability('compact', 'Claude Agent SDK exposes passive compact_boundary observation only, with no active compact RPC on Query.');
  }

  ownedProcesses(): readonly OwnedProcessIdentity[] {
    if (this.closed || !this.queryHandle || this.queryHandle.hasConfirmedExit?.()) return [];
    const list = this.queryHandle.ownedProcesses?.() ?? [];
    return list.filter((p) => Number.isInteger(p.pid) && p.pid > 0 && Boolean(p.createdAt) && Boolean(p.executable));
  }

  async close(reason?: string): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const active = this.activeTurn;
    const confirmedExit = active ? await this.endTurnQuery(active) : await this.teardownQuery();
    if (active && !active.settled) {
      if (active.submitted) {
        this.identityRules.markTurnCommitted(this.sessionId, 'unknown');
      }
      active.resolve({
        operationId: active.input.operationId,
        state: 'interrupted',
        ...(!active.submitted && confirmedExit ? { inputNotSubmitted: true as const } : {}),
        error: reason ?? 'Claude session closed while turn was active.',
        executionEnded: confirmedExit || !active.submitted,
        resourceState: confirmedExit ? 'resources_released' : 'release_unconfirmed',
      });
    }
    this.onClosed();
  }
}

export class ClaudeV3Driver implements ProviderDriver {
  readonly id = 'claude' as const;
  readonly lifecycle: ProviderLifecycle;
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
    nativeTitleSync: false,
    ephemeralHelperMode: true,
    backgroundTasks: true,
    subagents: true,
    // Declared strictly false until natively implemented & tested (enforced by ProviderRegistry).
    fork: false,
    rewind: false,
    compact: false,
    confinementModes: ['read-only', 'project-restricted', 'standard-local', 'trusted'] as const,
  };

  private readonly sessions = new Map<string, ClaudeProviderSession>();
  private readonly identityRules: IdentityRules;
  private readonly cards: CardAndApprovalManager;

  constructor(private readonly options: ClaudeDriverOptions = {}) {
    this.lifecycle = options.mode ?? 'persistent';
    this.identityRules = options.identityRules ?? new IdentityRules();
    this.cards = options.cards ?? new CardAndApprovalManager();
  }

  /** Direct C12 wrapper calling v1 `restoreClaudeTranscript` (exclusive create, truncates to last complete JSONL record). */
  restoreTranscript(copyPath: string, targetPath: string): { readonly bytes: number } {
    return v1RestoreClaudeTranscript(copyPath, targetPath);
  }

  async openSession(spec: SessionOpenSpec): Promise<ProviderSession> {
    assertSessionVisibility(spec.visibility, spec.visibility === 'durable' ? 'user-conversation' : 'helper-run');
    const extSpec = spec as ExtendedClaudeOpenSpec;
    const config = claudeConfigForSession(spec, this.options.defaultModel);
    const extraCtx = omitTurnScopedInputs(this.options.policyContextProvider?.(spec) ?? {});
    const policyCtx: ClaudePolicyContext = {
      cwd: spec.cwd,
      config,
      allowedRoots: spec.allowedRoots,
      protectedRoots: spec.protectedRoots,
      attachmentRoots: spec.attachmentRoots,
      hostTools: spec.hostTools,
      ...(spec.vaultRead ? { vaultReadPath: spec.vaultRead.path } : {}),
      ...(spec.vaultWrite ? { vaultWritePath: spec.vaultWrite.path } : {}),
      // D1: Do NOT store turn-scoped `context`, `images`, or `attachmentImagesLeft` on session policyCtx.
      ...(extSpec.defaultEffort !== undefined ? { defaultEffort: extSpec.defaultEffort } : {}),
      ...(extSpec.userSkills !== undefined ? { userSkills: extSpec.userSkills } : {}),
      ...(extSpec.stagedSkills !== undefined ? { stagedSkills: extSpec.stagedSkills } : {}),
      ...extraCtx,
    };

    // Fault 8: ALWAYS fail closed when no authentication route is configured (matching v1 `claude.ts:803`).
    const initialLiveConfig = await resolveLiveClaudeConfigAsync(this.options);
    const effectiveRoute = policyCtx.route ?? initialLiveConfig.route;
    if (!effectiveRoute) {
      throw coded(CLAUDE_ROUTE_REQUIRED_ERROR, 'FORBIDDEN');
    }

    // C12: Restore deleted Claude transcript from Lattice Aspect's copy before resuming a native session.
    const restoreSpec = policyCtx.transcriptRestore ?? this.options.transcriptRestoreProvider?.(spec);
    const transcriptRestored = spec.nativeId && restoreSpec
      ? applyClaudeTranscriptRestore(restoreSpec)
      : undefined;

    const session = new ClaudeProviderSession(
      spec,
      policyCtx,
      this.options,
      this.identityRules,
      this.cards,
      this.capabilities,
      () => { this.sessions.delete(spec.sessionId); },
      transcriptRestored,
    );
    this.sessions.set(spec.sessionId, session);
    return session;
  }

  async renameTitle(_sessionId: string, _title: string): Promise<{ readonly synced: boolean; readonly title: string }> {
    throw unsupportedClaudeCapability('nativeTitleSync', 'Claude Agent SDK Query exposes no mid-session rename control; Turn-1 title is passed at launch and ~/.claude transcripts are never mutated directly outside desktop handoff locks.');
  }

  async forkSession(_sessionId: string, _opts: { readonly newSessionId: string; readonly title?: string }): Promise<ProviderSession> {
    throw unsupportedClaudeCapability('fork', 'v1 does not fork Claude sessions and SDK forkSession writes directly to ~/.claude without custody/handoff locking.');
  }

  async rewindSession(_sessionId: string, _opts: { readonly toTurnId?: string; readonly steps?: number }): Promise<{ readonly rewound: boolean; readonly nativeId?: string }> {
    throw unsupportedClaudeCapability('rewind', 'v1 does not rewind Claude turns and SDK rewindFiles requires enableFileCheckpointing and only rewinds tracked files.');
  }

  async compactSession(_sessionId: string, _opts?: { readonly instructions?: string }): Promise<{ readonly compacted: boolean; readonly summary?: string }> {
    throw unsupportedClaudeCapability('compact', 'Claude Agent SDK exposes passive compact_boundary observation only, with no active compact RPC on Query.');
  }

  async respondControl(
    sessionId: string,
    response: ProviderControlResponse,
  ): Promise<{ readonly accepted: boolean; readonly state: 'sent' | 'resolved' }> {
    const session = this.sessions.get(sessionId);
    if (!session) return { accepted: false, state: 'resolved' };
    return session.respondControl(response);
  }

  async prewarm(spec: {
    readonly cwd: string;
    readonly confinement: ConfinementMode;
    readonly accountIdentity?: string;
  }): Promise<ClaudeWarmSlotHandle> {
    // D6: No Claude subprocess is launched here — Claude Agent SDK spawns on demand when a turn executes.
    // Report cold status truthfully instead of implying a warm process is ready.
    return {
      slotId: `claude-cold-${randomUUID().slice(0, 8)}`,
      provider: 'claude',
      cwd: spec.cwd,
      confinement: spec.confinement,
      ...(spec.accountIdentity !== undefined ? { accountIdentity: spec.accountIdentity } : {}),
      threadStarted: false,
      state: 'cold',
      ready: false,
      processStarted: false,
      note: 'No Claude subprocess was launched; Claude starts on demand when a turn executes.',
      createdAt: new Date().toISOString(),
      dispose: async () => undefined,
    };
  }

  async dispose(): Promise<void> {
    const active = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(active.map((s) => s.close().catch(() => undefined)));
  }
}
