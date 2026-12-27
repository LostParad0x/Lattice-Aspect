import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ManagedConfig, OwnedProcessIdentity, RuntimeDecision, RuntimeQuestion, RuntimeModel, RuntimeTree } from '../../../../shared/unified.js';
import type { ResolvedBinary } from '../../common.js';
import type { VaultNoteWriter } from '../../../vault/direct-writes.js';
import type { RuntimeSpec } from '../../../agents/managed/contract.js';
import {
  checkCommandLine,
  checksKey,
  helpNotices,
  probeChecks,
  requireVersion,
  type CliChecks,
} from '../../../agents/managed/cli-checks.js';
import { probeKey, probeVersion } from '../../../agents/managed/version-probe.js';
import { hermesEnvironment, hermesPromptError, hermesUsage, hermesUsageFile, parseHermesModels, recordHermesModels, type HermesUsageRecord } from '../../../agents/managed/hermes.js';
import { HERMES_DEFAULT_MODEL, HERMES_MODEL_PREFIX } from '../../../../shared/local-runtimes.js';
import {
  ACP_PROTOCOL,
  acpAnswer,
  acpCallRecord,
  acpPrompt,
  acpRequestPaths,
  acpRequestParts,
  acpScope,
  hermesTextDelta,
  AcpClient,
  bridgeToolOf,
  FILE_KINDS,
  outputFiles,
  pickOption,
  REVIEW_KINDS,
  WRITE_KINDS,
  type AcpPermissionOption,
  type AcpStop,
  type AcpToolCall,
  type AcpUpdate,
} from '../../../agents/managed/acp-turn.js';
import { pinRuntimeBinary, type RuntimePin } from '../../../agents/managed/binary-identity.js';
import { JsonRpcProcess } from '../../../agents/managed/json-rpc.js';
import { rpcSignal, signalOf, withSignal } from '../../../agents/managed/limit-signals.js';
import {
  CHILD_UPDATE_METHOD,
  CHILD_UPDATES,
  childMarker,
  childSession,
  configValue,
  MAX_CHILDREN,
  NATIVE_CHILD_TOOL_NAMESPACE,
  openCodeBridgeNamespaceCollision,
  openCodeBridgeToolOf,
  openCodeManagedConformanceEnvironment,
  openCodeOnce,
  openCodeReject,
  providerConfiguration,
  routeValue,
  sameChild,
  titleOverride,
  writeOpenCodeTurnConfiguration,
  type ChildSession,
  type VerifiedOpenCodeRoute,
} from '../../../agents/managed/opencode.js';
import { verifyOpenCodeProjectIsolation } from '../../../agents/managed/opencode-isolation.js';
import type { OpenCodeProbeCustody } from '../../../agents/managed/opencode-probe-runtime.js';
import { runtimeEnvironment } from '../../../agents/managed/runtime-environment.js';
import { grokEnvironment } from '../../../agents/managed/grok.js';
import { runtimeJobs, type RuntimeJobs } from '../../../agents/managed/runtime-job.js';
import { isProviderBrokerJobs, resolveProviderRuntimeJobs, type ProviderBrokerOptions } from './provider-broker.js';
import type {
  CancelTurnResult,
  LocalSubBackend,
  ProviderCapabilities,
  ProviderControlRequest,
  ProviderControlResponse,
  ProviderDriver,
  ProviderId,
  ProviderSession,
  ProviderTurnInput,
  ProviderTurnResult,
  ProviderTurnSink,
  SessionOpenSpec,
} from '../contract.js';
import { assertControlScope } from '../contract.js';
import {
  ACP_DIALECTS,
  assertOpenCodeNativeExecutable,
  collectAcpSecrets,
  GROK_CONTRACT,
  grokOpen,
  GrokSandboxProfileGuard,
  grokSandboxProfileFor,
  grokVersion,
  HermesMcpRetentionGuard,
  OpenCodeIsolationProbeCache,
  OpenCodePostCreationGuard,
  openCodeManagedEnvironment,
  openCodeManagedProfile,
  openCodeTrustedEnvironment,
  prepareOpenCodePrivateProfile,
  scrubAcpError,
  scrubAcpSignal,
  type AcpDialect,
  type AcpDialectKey,
  type AcpMcpServerDefinition,
  type AcpSessionPolicyInput,
  type AcpToolBridgeConfig,
  type AsyncCommandRunner,
  type OpenCodeLocalRoute,
} from './acp-dialects.js';
import { AntigravityPerTurnDriver, type AntigravityPerTurnDriverOptions } from './antigravity-perturn-driver.js';
import { missingBinary } from './missing-binary.js';

/**
 * Unified Persistent ACP Engine (`server/providers/v3/drivers/acp-driver.ts`).
 *
 * Keeps ONE persistent ACP child process per open `ProviderSession` across multiple turns,
 * driven by the declarative `AcpDialect` table (`acp-dialects.ts`):
 * - `antigravity` (`agy acp`, with Phase 0 automatic fallback to `AntigravityPerTurnDriver`)
 * - `grok` (`grok agent stdio`)
 * - `opencode` (`opencode acp`)
 * - `local` / `hermes` (`hermes acp`)
 *
 * Zero `electron` imports. `accountIdentity?: string` is plain metadata ONLY (Requirement #6).
 */

const SETUP_TIMEOUT_MS = 60_000;
const CANCEL_GRACE_MS = 10_000;
const GROK_PROBE_TIMEOUT_MS = 15_000;
const MAX_TEXT = 200_000;
const SESSION_ID_RE = /^[A-Za-z0-9_.:-]{4,200}$/;

export type AcpExtraInputs = {
  readonly context?: RuntimeSpec['context'];
  readonly images?: readonly string[];
  readonly defaultEffort?: RuntimeSpec['defaultEffort'];
  readonly userSkills?: RuntimeSpec['userSkills'];
  readonly stagedSkills?: readonly string[];
  readonly attachmentImagesLeft?: ReadonlyArray<{ readonly name: string; readonly bytes: number; readonly reason: 'size' | 'count' }>;
  readonly vaultWrite?: { readonly path: string; readonly writer?: unknown };
};
type ExtendedAcpOpenSpec = SessionOpenSpec & AcpExtraInputs;
type ExtendedAcpTurnInput = ProviderTurnInput & AcpExtraInputs;

/** K4: Injectable Grok `--version` + `--help` launch contract probe (defaults to v1 `grok.ts` / `cli-checks.ts`). */
export interface GrokHelpProbe {
  probe(bin: ResolvedBinary, env: NodeJS.ProcessEnv): Promise<{ readonly version: string; readonly checks: CliChecks }>;
}

const defaultGrokHelpProbe: GrokHelpProbe = {
  async probe(bin, env) {
    const key = probeKey('grok', bin, env);
    const probed = await probeVersion(key, bin, env, GROK_PROBE_TIMEOUT_MS);
    const version = requireVersion('The Grok CLI', grokVersion(probed.stdout), probed.stdout, probed.reason);
    const checks = await probeChecks(checksKey(key, version), bin, env, GROK_CONTRACT, version, GROK_PROBE_TIMEOUT_MS);
    return { version, checks };
  },
};

/** O3: Narrow subset of v1 `runtimeJobs` used for OpenCode kept-siblings custody handoff. */
export type OpenCodeJobsHandle = Pick<typeof runtimeJobs, 'force' | 'heldFor' | 'claimHeld' | 'releaseHeld' | 'endJob'>;

/** O3: Handoff payload emitted when an OpenCode session exits cleanly with non-OpenCode job siblings held via `holdAfterExit`. */
export interface OpenCodeKeptSiblingsHandoff {
  readonly sessionId: string;
  readonly generation: string;
  readonly cwd: string;
  readonly held: ReadonlyArray<{
    readonly key: string;
    readonly atExit: NonNullable<RuntimeTree['atExit']>;
    readonly command?: string;
  }>;
  readonly childSessions: readonly ChildSession[];
  claim(): string[];
  release(): void;
  forceEnd(): Promise<void>;
}

function mergeVaultWrite(
  primary?: { readonly path: string; readonly writer?: unknown },
  fallback?: { readonly path: string; readonly writer?: unknown },
): { readonly path: string; readonly writer?: VaultNoteWriter } | undefined {
  const chosen = primary ?? fallback;
  if (!chosen) return undefined;
  const writer = (chosen.writer !== undefined
    ? chosen.writer
    : fallback && fallback.path === chosen.path
      ? fallback.writer
      : undefined) as VaultNoteWriter | undefined;
  return {
    path: chosen.path,
    ...(writer !== undefined ? { writer } : {}),
  };
}
/** Known ACP completed stop reasons matching v1 (`acp-turn.ts` `AcpStop` excluding `'cancelled'`). */
const KNOWN_ACP_FINISHED_STOPS: ReadonlySet<string> = new Set<AcpStop>([
  'end_turn',
  'max_tokens',
  'max_turn_requests',
  'refusal',
]);
const isToolCallId = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 512;

function realPathOrUndefined(value: string): string | undefined {
  try { return path.resolve(fs.realpathSync.native(value)); } catch { return undefined; }
}

/** Matches v1 `opencode.ts:95-101`: a private-profile launch folder is never adopted through a link, junction, or alternate spelling. */
function isDirectDirectory(dir: string, create = false): boolean {
  try {
    if (create) fs.mkdirSync(dir, { recursive: true });
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    const canonical = realPathOrUndefined(dir);
    const resolved = path.resolve(dir);
    if (!canonical) return false;
    return process.platform === 'win32'
      ? canonical.toLocaleLowerCase() === resolved.toLocaleLowerCase()
      : canonical === resolved;
  } catch {
    return false;
  }
}

/** D7: Creates and verifies an empty direct `<profile>/launch` directory for OpenCode below Trusted (v1 `opencode.ts:525-534`). */
function prepareOpenCodeLaunchDir(launchCwd: string): string {
  if (!isDirectDirectory(launchCwd, true)) {
    throw Object.assign(
      new Error(`OpenCode needs a private launch folder at "${launchCwd}". If that path is a file or link, move the entry itself aside without following it. Otherwise, check that Lattice Aspect can create and access the folder. Then retry. Nothing was sent.`),
      { code: 'FORBIDDEN' },
    );
  }
  let entries: string[];
  try {
    entries = fs.readdirSync(launchCwd);
  } catch {
    throw Object.assign(
      new Error(`OpenCode could not read its private launch folder "${launchCwd}". Restore access to that folder and retry. Nothing was sent.`),
      { code: 'FORBIDDEN' },
    );
  }
  if (entries.length > 0) {
    throw Object.assign(
      new Error(`OpenCode's private launch folder "${launchCwd}" must be empty. Move only its contents to a safe location outside the private profile, then retry. Nothing was sent.`),
      { code: 'FORBIDDEN' },
    );
  }
  return launchCwd;
}

export interface AcpTransport {
  isInitialAuthRefusal?(error: Error): boolean;
  isInitialInternalError?(error: Error): boolean;
  request(method: string, params: unknown, timeoutMs?: number, beforeWrite?: () => void): Promise<unknown>;
  notify(method: string, params: unknown): Promise<void>;
  respond(id: unknown, result: unknown): Promise<void>;
  refuse(id: unknown, code: number, message: string): Promise<void>;
  onRequest(listener: (id: unknown, method: string, params: unknown) => void): void;
  onNotification(listener: (method: string, params: unknown) => void): void;
  onClose(listener: (error: Error) => void): void;
  ownedProcesses?(): readonly OwnedProcessIdentity[];
  close(): Promise<void>;
  forceEnd(): Promise<{ readonly ended: boolean; readonly resourcesReleased: boolean; readonly jobEndedEmpty?: boolean; readonly detail?: string }>;
}

export interface AcpTransportLaunch {
  readonly dialect: AcpDialect;
  readonly bin: ResolvedBinary;
  readonly cwd: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly sessionId: string;
  readonly secrets: readonly string[];
  readonly generation?: string;
  readonly isOrderlyCompletion?: () => boolean;
  readonly jobs?: RuntimeJobs;
  readonly providerBroker?: ProviderBrokerOptions;
}

export type AcpTransportFactory = (launch: AcpTransportLaunch) => Promise<AcpTransport>;

export interface AcpDriverOptions {
  readonly dialect: AcpDialectKey | AcpDialect;
  readonly bin?: ResolvedBinary;
  /** Optional dynamic binary resolver evaluated per open/listModels so runtime config updates take effect immediately. */
  readonly resolveBin?: () => ResolvedBinary | undefined;
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
  readonly dataDir?: string;
  readonly transportFactory?: AcpTransportFactory;
  readonly commandRunner?: AsyncCommandRunner;
  /** Optional MCP servers & tool-bridge providers for session setup. */
  readonly resolveSessionPolicy?: (spec: SessionOpenSpec) => Partial<Pick<
    AcpSessionPolicyInput,
    'mcpServers' | 'toolBridge' | 'emptyBridge' | 'vaultRead' | 'vaultWrite' | 'protectedRoots' | 'searchProtected'
  >>;
  /** Antigravity-only: whether Live Check 3 (`agy acp`) has passed on this install. When false, delegates in Phase 0 to `AntigravityPerTurnDriver`. */
  readonly agyAcpLiveVerified?: boolean;
  /** Antigravity-only: custom `AntigravityPerTurnDriver` instance or options for `Project Restricted` and live-check fallback. */
  readonly antigravityPerTurn?: AntigravityPerTurnDriver | AntigravityPerTurnDriverOptions;
  /** Opt-in Rust Win32 broker options (`LATTICE_NATIVE_PROVIDER_BROKER`, OFF by default in both v1 and v2). */
  readonly providerBroker?: ProviderBrokerOptions;
  /** Grok-only: shared sandbox-profile resume guard across sessions. */
  readonly grokSandboxGuard?: GrokSandboxProfileGuard;
  /** Grok-only (K4): optional launch contract `--help` probe (defaults to v1 `GROK_CONTRACT` probe). */
  readonly grokHelpProbe?: GrokHelpProbe;
  /** Hermes-only: shared MCP retention guard across resumes. */
  readonly hermesRetentionGuard?: HermesMcpRetentionGuard;
  /** OpenCode-only: isolation probe cache, post-creation trust/route guard, profile, route & kept-siblings (O3) config. */
  readonly openCode?: {
    readonly isolationCache?: OpenCodeIsolationProbeCache;
    readonly postCreationGuard?: OpenCodePostCreationGuard;
    readonly testOnlyLauncher?: boolean;
    readonly platform?: NodeJS.Platform;
    readonly probeCustody?: OpenCodeProbeCustody;
    readonly localRoute?: OpenCodeLocalRoute | ((spec: SessionOpenSpec) => OpenCodeLocalRoute | undefined);
    readonly runIsolationProbe?: (bin: ResolvedBinary, cwd: string) => Promise<{ readonly verified: boolean; readonly detail?: string }>;
    /** O3: optional injectable job handle (defaults to v1 `runtimeJobs`). */
    readonly jobs?: OpenCodeJobsHandle;
    /** O3: callback invoked on orderly OpenCode exit when non-OpenCode siblings remain held in the session's job. */
    readonly onKeptSiblings?: (handoff: OpenCodeKeptSiblingsHandoff) => Promise<void> | void;
  };
}

/** Default real stdio ACP transport backed by `JsonRpcProcess` + `AcpClient` with pre-truncation secret scrubbing. */
export async function createStdioAcpTransport(launch: AcpTransportLaunch): Promise<AcpTransport> {
  const hide = (text: string) => scrubAcpError(text, launch.secrets, 4_000);
  const starterRuntime = launch.dialect.key === 'local-hermes' ? 'hermes' : launch.dialect.key;
  const generation = launch.generation ?? randomUUID();
  const isOpenCode = launch.dialect.key === 'opencode';
  const jobs = launch.jobs ?? resolveProviderRuntimeJobs(launch.providerBroker);
  const rpc = new JsonRpcProcess(
    launch.bin,
    launch.cwd,
    [...launch.args],
    launch.env,
    generation,
    launch.sessionId,
    {
      jobs,
      runtime: starterRuntime,
      ...(isOpenCode
        ? {
          endProgramAfterRootExit: true,
          normalProgramCleanup: () => Boolean(launch.isOrderlyCompletion?.()),
        }
        : {}),
    },
  );
  const acp = new AcpClient(rpc, hide);
  let transportClosed = false;
  const unsubBrokerCrash = isProviderBrokerJobs(jobs)
    ? jobs.subscribeBrokerCrash(generation, (reason) => {
        if (transportClosed) return;
        rpc.abortWithError(Object.assign(new Error(reason), { code: 'BROKER_EXITED' }));
      })
    : undefined;
  try {
    await rpc.own();
  } catch (err) {
    unsubBrokerCrash?.();
    throw err;
  }
  void rpc.identify(() => undefined).catch(() => undefined);
  void rpc.exited.finally(() => { unsubBrokerCrash?.(); });

  return {
    ownedProcesses() {
      if (transportClosed) return [];
      const id = rpc.currentIdentity();
      return id && Number.isInteger(id.pid) && id.pid > 0 && Boolean(id.createdAt) && Boolean(id.executable) ? [id] : [];
    },
    isInitialAuthRefusal(error) { return acp.isInitialAuthRefusal(error); },
    isInitialInternalError(error) { return acp.isInitialInternalError(error); },
    request(method, params, timeoutMs, beforeWrite) {
      return acp.request(method, params, timeoutMs, beforeWrite);
    },
    notify(method, params) {
      return acp.notify(method, params);
    },
    respond(id, result) {
      return acp.respond(id, result);
    },
    refuse(id, code, message) {
      return acp.refuse(id, code, message);
    },
    onRequest(listener) {
      acp.onRequest = listener;
    },
    onNotification(listener) {
      acp.onNotification = listener;
    },
    onClose(listener) {
      const prior = rpc.onClose;
      rpc.onClose = (error) => {
        prior?.(error);
        listener(error);
      };
    },
    async close() {
      transportClosed = true;
      unsubBrokerCrash?.();
      if (isOpenCode && !launch.isOrderlyCompletion?.()) {
        jobs.force(generation);
      }
      await rpc.close().catch(() => undefined);
    },
    async forceEnd() {
      const brokerBacked = isProviderBrokerJobs(jobs) && jobs.isRustOwned(generation);
      if (isOpenCode || brokerBacked) jobs.force(generation);
      let endError: unknown;
      try {
        await rpc.endOwned();
      } catch (err) {
        endError = err;
      }
      if (brokerBacked) {
        const liveSurvivors = rpc.tree()?.atExit?.live ?? 0;
        if (endError || liveSurvivors > 0) {
          const detail = endError instanceof Error
            ? endError.message
            : `Provider broker job still has ${liveSurvivors} live descendant process(es); custody remains unresolved.`;
          return { ended: false, resourcesReleased: false, detail };
        }
      }
      const exited = await Promise.race([
        rpc.exited.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), CANCEL_GRACE_MS)),
      ]);
      if (!brokerBacked || exited) {
        transportClosed = true;
        unsubBrokerCrash?.();
      }
      const jobEndedEmpty = isOpenCode && !endError && exited && rpc.confirmedJobEnd();
      return { ended: exited, resourcesReleased: exited, ...(jobEndedEmpty ? { jobEndedEmpty: true } : {}) };
    },
  };
}

function asManagedConfig(spec: SessionOpenSpec): ManagedConfig {
  const access = spec.confinement === 'project-restricted' || spec.confinement === 'read-only' ? 'restricted' : 'standard';
  const approvals = spec.confinement === 'trusted' ? 'trusted' : spec.config?.approvals ?? 'ask';
  const role = spec.confinement === 'read-only' ? 'review' : spec.config?.role ?? (spec.config?.policy === 'workspace' ? 'edit' : 'review');
  const policy = role === 'edit' || role === 'test' ? 'workspace' : 'review';
  const network = spec.config?.network ?? (spec.confinement === 'project-restricted' || spec.confinement === 'read-only' ? 'off' : 'on');
  const trustRuntime = spec.config?.trustRuntime ?? (spec.confinement === 'trusted');
  if (spec.config) {
    return { ...spec.config, model: spec.config.model || 'default', policy, role, access, approvals, network, trustRuntime };
  }
  return { model: 'default', policy, role, access, approvals, network, trustRuntime };
}

/**
 * The binary a driver holds when it was given none (2026-12-10, fail closed): one that cannot be launched, so a turn is
 * refused with the plain reason. It used to be a bare command name (`agy`, `grok`, `hermes`) or a guessed OpenCode path,
 * which let the operating system start whatever copy it found on PATH.
 */
function defaultBinaryFor(dialect: AcpDialect): ResolvedBinary {
  switch (dialect.key) {
    case 'antigravity': return missingBinary('agy', dialect.label, 'antigravityBinary');
    case 'grok': return missingBinary('grok', dialect.label, 'grokBinary');
    case 'opencode': return { ...missingBinary('opencode', dialect.label, 'opencodeBinary'), path: process.platform === 'win32' ? 'C:\\opencode\\opencode.exe' : '/usr/local/bin/opencode' };
    case 'local-hermes': return missingBinary('hermes', dialect.label, 'hermesBinary');
  }
}

interface PendingControl {
  readonly requestId: string;
  readonly toolCallId?: string;
  readonly resolve: (response: ProviderControlResponse) => Promise<{ readonly accepted: boolean; readonly state: 'sent' | 'resolved' }>;
  readonly cancel: (reason: string) => void;
}

// Bind the service's probe to this precise launch. The runtime host independently
// pins the executable and checks the route before opening a profile or starting ACP.
function openCodeFingerprint(bin: ResolvedBinary, pin: RuntimePin, sessionId: string, cwd: string, route: OpenCodeLocalRoute): string {
  return createHash('sha256').update(JSON.stringify([
    bin.path, bin.prefixArgs ?? [], pin.identity, sessionId, cwd, route.providerId, route.modelId, route.baseUrl,
    route.contextTokens, route.contextSource,
  ])).digest('hex');
}

export class AcpDriver implements ProviderDriver {
  readonly id: ProviderId;
  readonly localBackend?: LocalSubBackend;
  readonly lifecycle = 'persistent' as const;
  readonly capabilities: ProviderCapabilities;
  readonly dialect: AcpDialect;

  private readonly bin: ResolvedBinary;
  private readonly resolveBin?: AcpDriverOptions['resolveBin'];
  private readonly env: NodeJS.ProcessEnv;
  private readonly home: string;
  private readonly dataDir?: string;
  private readonly transportFactory: AcpTransportFactory;
  private readonly commandRunner?: AsyncCommandRunner;
  private readonly resolveSessionPolicy?: AcpDriverOptions['resolveSessionPolicy'];
  private readonly agyAcpLiveVerified: boolean;
  private readonly antigravityPerTurn?: AntigravityPerTurnDriver;
  private readonly grokSandboxGuard: GrokSandboxProfileGuard;
  private readonly grokHelpProbe: GrokHelpProbe;
  private readonly hermesRetentionGuard: HermesMcpRetentionGuard;
  private readonly openCodeIsolationCache: OpenCodeIsolationProbeCache;
  private readonly openCodePostCreationGuard: OpenCodePostCreationGuard;
  private readonly openCodeOpts: AcpDriverOptions['openCode'];
  private readonly providerBroker?: ProviderBrokerOptions;
  private readonly sessions = new Map<string, {
    readonly session: ProviderSession;
    readonly respondControl: (response: ProviderControlResponse) => Promise<{ readonly accepted: boolean; readonly state: 'sent' | 'resolved' }>;
  }>();

  constructor(options: AcpDriverOptions) {
    this.dialect = typeof options.dialect === 'string' ? ACP_DIALECTS[options.dialect] : options.dialect;
    this.id = this.dialect.providerId;
    if (this.dialect.localBackend) this.localBackend = this.dialect.localBackend;
    this.capabilities = this.dialect.capabilities;
    this.bin = options.bin ?? defaultBinaryFor(this.dialect);
    this.resolveBin = options.resolveBin;
    this.env = options.env ?? (this.dialect.key === 'grok' ? grokEnvironment(process.env)
      : this.dialect.key === 'local-hermes' ? hermesEnvironment(process.env) : runtimeEnvironment(process.env));
    this.home = options.home ?? os.homedir();
    this.dataDir = options.dataDir;
    this.transportFactory = options.transportFactory ?? createStdioAcpTransport;
    this.commandRunner = options.commandRunner;
    this.resolveSessionPolicy = options.resolveSessionPolicy;
    // LIVE-ASSUMPTION (LIVE-CHECK-3-AGY-ACP): default `agyAcpLiveVerified` is `false` until Live Check 3 passes.
    this.agyAcpLiveVerified = options.agyAcpLiveVerified ?? false;
    this.providerBroker = options.providerBroker;
    if (this.dialect.key === 'antigravity') {
      this.antigravityPerTurn = options.antigravityPerTurn instanceof AntigravityPerTurnDriver
        ? options.antigravityPerTurn
        : new AntigravityPerTurnDriver({
          bin: this.bin,
          env: this.env,
          ...(this.providerBroker ? { providerBroker: this.providerBroker } : {}),
          ...(options.antigravityPerTurn ?? {}),
        });
    }
    const guardStore = this.dataDir ? { dataDir: this.dataDir } : undefined;
    this.grokSandboxGuard = options.grokSandboxGuard ?? new GrokSandboxProfileGuard(guardStore);
    this.grokHelpProbe = options.grokHelpProbe ?? defaultGrokHelpProbe;
    this.hermesRetentionGuard = options.hermesRetentionGuard ?? new HermesMcpRetentionGuard(guardStore);
    this.openCodeIsolationCache = options.openCode?.isolationCache ?? new OpenCodeIsolationProbeCache();
    this.openCodePostCreationGuard = options.openCode?.postCreationGuard ?? new OpenCodePostCreationGuard(guardStore);
    this.openCodeOpts = options.openCode;
  }

  /** A live resolver's answer is final: when it finds nothing the turn is refused, never run on the binary seen at start. */
  private currentBin(): ResolvedBinary {
    if (!this.resolveBin) return this.bin;
    return this.resolveBin() ?? defaultBinaryFor(this.dialect);
  }

  /** Run in the service while this send still owns the reserved custody record.
   * Process callbacks stay here. Only the checked launch goes over authenticated IPC. */
  async checkManagedOpenCode(sessionId: string, cwd: string, route: OpenCodeLocalRoute, custody?: OpenCodeProbeCustody,
    progress?: (text: string, topic?: 'opencode-storage') => void): Promise<SessionOpenSpec['openCodeCheck']> {
    if (this.dialect.key !== 'opencode') throw new Error('Only OpenCode can verify this launch.');
    if (this.openCodeOpts?.runIsolationProbe || this.openCodeOpts?.testOnlyLauncher) return undefined;
    const bin = this.currentBin();
    assertOpenCodeNativeExecutable(bin, { platform: this.openCodeOpts?.platform });
    const pin = await pinRuntimeBinary(bin, undefined, 'opencode');
    const verified = routeValue(route);
    if (!verified || verified.authentication !== 'none') throw new Error('OpenCode needs a credential-free local route.');
    await verifyOpenCodeProjectIsolation(bin, pin, cwd, (home, root) => openCodeManagedConformanceEnvironment(this.env, home, root), {
      custody,
      onWait: () => progress?.('Verifying OpenCode project isolation before sending. The first check may take several minutes.'),
      onLocation: message => progress?.(message, 'opencode-storage'),
    });
    await pin.verify();
    const checked = { providerId: route.providerId, modelId: route.modelId, baseUrl: verified.baseUrl,
      ...(route.contextTokens !== undefined ? { contextTokens: route.contextTokens } : {}),
      ...(route.contextSource ? { contextSource: route.contextSource } : {}) };
    return { route: checked, fingerprint: openCodeFingerprint(bin, pin, sessionId, cwd, checked) };
  }

  /** Async non-blocking model listing (never `spawnSync`). */
  async listModels(cwd: string): Promise<RuntimeModel[]> {
    if (!this.dialect.listModelsAsync) {
      throw Object.assign(new Error(`${this.dialect.label} does not expose CLI model listing.`), { code: 'UNSUPPORTED' });
    }
    return this.dialect.listModelsAsync(this.currentBin(), cwd, this.env, this.commandRunner);
  }

  async respondControl(
    sessionId: string,
    response: ProviderControlResponse,
  ): Promise<{ readonly accepted: boolean; readonly state: 'sent' | 'resolved' }> {
    const entry = this.sessions.get(sessionId);
    if (!entry) {
      throw Object.assign(new Error(`No active ${this.dialect.label} ACP session '${sessionId}'.`), { code: 'SESSION_NOT_FOUND' });
    }
    return entry.respondControl(response);
  }

  async openSession(spec: SessionOpenSpec): Promise<ProviderSession> {
    if (spec.provider !== this.id) {
      throw Object.assign(new Error(`AcpDriver(${this.dialect.key}) cannot open provider '${spec.provider}'.`), { code: 'UNSUPPORTED_BACKEND' });
    }

    // Requirement #2: Antigravity automatically delegates in Phase 0 to first-class `AntigravityPerTurnDriver`
    // for `Project Restricted` OR whenever `LIVE-CHECK-3-AGY-ACP` is not yet verified on this install.
    if (this.dialect.key === 'antigravity' && (spec.confinement === 'project-restricted' || !this.agyAcpLiveVerified)) {
      return this.antigravityPerTurn!.openSession(spec);
    }

    const extSpec = spec as ExtendedAcpOpenSpec;
    const config = asManagedConfig(spec);
    if (this.dialect.key === 'local-hermes' && config.model !== 'default'
      && (!config.model.startsWith(HERMES_MODEL_PREFIX) || !/^[!-~]{1,300}$/.test(config.model.slice(HERMES_MODEL_PREFIX.length)))) {
      throw Object.assign(new Error('Choose a model listed by Hermes or the Hermes profile default. Nothing was sent.'), { code: 'UNAVAILABLE' });
    }
    const extraPolicy = this.resolveSessionPolicy?.(spec) ?? {};
    const toAcpBridge = (b: NonNullable<SessionOpenSpec['toolBridge']>): AcpToolBridgeConfig => ({
      name: b.name,
      command: b.command,
      args: [...b.args],
      env: { ...(b.env ?? {}) },
      ...(b.folder ? { folder: b.folder } : {}),
    });
    const specBridge: AcpToolBridgeConfig | undefined = spec.toolBridge ? toAcpBridge(spec.toolBridge) : undefined;
    const specEmptyBridge: AcpToolBridgeConfig | undefined = spec.emptyBridge ? toAcpBridge(spec.emptyBridge) : undefined;
    const resolvedVaultWrite = mergeVaultWrite(extraPolicy.vaultWrite, extSpec.vaultWrite);
    const policyInput: AcpSessionPolicyInput = {
      sessionId: spec.sessionId,
      cwd: spec.cwd,
      confinement: spec.confinement,
      nativeId: spec.nativeId,
      config,
      protectedRoots: extraPolicy.protectedRoots ?? spec.protectedRoots,
      searchProtected: extraPolicy.searchProtected ?? spec.searchProtected,
      allowedRoots: spec.allowedRoots,
      attachmentRoots: spec.attachmentRoots,
      hostTools: spec.hostTools,
      toolBridge: extraPolicy.toolBridge ?? specBridge,
      emptyBridge: extraPolicy.emptyBridge ?? specEmptyBridge,
      mcpServers: extraPolicy.mcpServers ?? (spec.mcpServers as Readonly<Record<string, AcpMcpServerDefinition>> | undefined),
      vaultRead: extraPolicy.vaultRead ?? spec.vaultRead,
      ...(resolvedVaultWrite ? { vaultWrite: resolvedVaultWrite } : {}),
      home: this.home,
    };

    // Dialect pre-launch validation (e.g., Hermes 16-server/64 KB caps BEFORE launch, Grok/OpenCode confinement).
    this.dialect.validateOpen(spec, policyInput);

    // Grok sandbox-profile resume guard (K2).
    if (this.dialect.key === 'grok') {
      const profile = grokSandboxProfileFor(config, spec.confinement);
      const convKey = spec.nativeId ?? spec.sessionId;
      this.grokSandboxGuard.verifyResume(convKey, profile);
    }

    // OpenCode native executable, private per-agent profile, tool bridge overlay, isolation probe & post-creation guard (O1-O4, D7).
    const activeBin = this.currentBin();
    let launchEnv = { ...this.env };
    let launchCwd = spec.cwd;
    let openCodeClosedProfile: string | undefined;
    let checkedOpenCodePin: RuntimePin | undefined;
    let privateLocalModel = false;
    let openCodeTempLaunchRoot: string | undefined;
    let removeOpenCodeTurnConfig: () => void = () => undefined;
    let removeOpenCodeLaunchDir: () => void = () => undefined;
    const sessionGeneration = randomUUID();
    const sessionJobs = resolveProviderRuntimeJobs(this.providerBroker);
    const openCodeJobs: OpenCodeJobsHandle = this.openCodeOpts?.jobs ?? sessionJobs;
    const onOpenCodeKeptSiblings = this.openCodeOpts?.onKeptSiblings;
    // O3: Starts false; flips true ONLY after a turn completes with an orderly stop reason (never mid-turn or on cancel/error).
    let orderlyCompletion = false;
    let grokHelpNotice: string | undefined;
    if (this.dialect.key === 'opencode') {
      assertOpenCodeNativeExecutable(activeBin, {
        testOnlyLauncher: this.openCodeOpts?.testOnlyLauncher,
        platform: this.openCodeOpts?.platform,
      });
      const approvals = this.dialect.effectiveApprovals(config, spec.confinement);
      const trusted = approvals === 'trusted';
      const configured = typeof this.openCodeOpts?.localRoute === 'function'
        ? this.openCodeOpts.localRoute(spec)
        : this.openCodeOpts?.localRoute;
      const localRoute = this.openCodeOpts?.localRoute ? configured : spec.openCodeCheck?.route;
      const verifiedRoute: VerifiedOpenCodeRoute | undefined = routeValue(localRoute);
      privateLocalModel = !trusted && !!this.dataDir && verifiedRoute?.authentication === 'none'
        && config.model === verifiedRoute.providerId + '/' + verifiedRoute.modelId;
      if (spec.openCodeCheck) {
        const checked = spec.openCodeCheck.route;
        checkedOpenCodePin = await pinRuntimeBinary(activeBin, undefined, 'opencode');
        if (trusted || !verifiedRoute || verifiedRoute.authentication !== 'none'
          || verifiedRoute.providerId !== checked.providerId || verifiedRoute.modelId !== checked.modelId || verifiedRoute.baseUrl !== checked.baseUrl
          || config.model !== checked.providerId + '/' + checked.modelId
          || spec.openCodeCheck.fingerprint !== openCodeFingerprint(activeBin, checkedOpenCodePin, spec.sessionId, spec.cwd, checked)) {
          throw Object.assign(new Error('OpenCode or its selected local model changed after the isolation check. Nothing was sent.'), { code: 'STALE' });
        }
      }
      const routeKey = verifiedRoute ? `${verifiedRoute.providerId}/${verifiedRoute.modelId}@${verifiedRoute.baseUrl}` : `native:${config.model}`;

      // Check tool-bridge namespace collisions against owner MCP servers (reusing v1 `opencode.ts`).
      if (policyInput.toolBridge) {
        const mcpRecord: Record<string, { type: 'stdio'; command: string; args?: string[]; env?: Record<string, string> } | { type: 'http' | 'sse'; url: string; headers?: Record<string, string> }> = {};
        for (const [name, def] of Object.entries(policyInput.mcpServers ?? {})) {
          if (def.type === 'stdio') mcpRecord[name] = { type: 'stdio', command: def.command ?? '', args: [...(def.args ?? [])], env: { ...(def.env ?? {}) } };
          else mcpRecord[name] = { type: def.type, url: def.url ?? '', headers: { ...(def.headers ?? {}) } };
        }
        const collision = openCodeBridgeNamespaceCollision(
          {
            name: policyInput.toolBridge.name,
            command: policyInput.toolBridge.command,
            args: [...policyInput.toolBridge.args],
            env: { ...policyInput.toolBridge.env },
            folder: policyInput.toolBridge.folder ?? '',
          },
          policyInput.hostTools?.length
            ? { specs: policyInput.hostTools.map((name) => ({ name })) as never, call: undefined as never }
            : undefined,
          mcpRecord,
        );
        if (collision) {
          throw Object.assign(
            new Error(`The owner MCP server name "${collision}" collides with Lattice Aspect's reserved turn-scoped OpenCode tool namespace. Nothing was sent.`),
            { code: 'CONFLICT' },
          );
        }
      }

      // Post-creation trust & route lock-in guard (disk-backed when dataDir is set).
      this.openCodePostCreationGuard.verify(spec.sessionId, { trusted, routeKey });

      // Private per-agent profile setup when dataDir is configured.
      if (this.dataDir) {
        const profile = openCodeManagedProfile(this.dataDir, spec.sessionId);
        prepareOpenCodePrivateProfile(profile.path, profile.root, spec.cwd, localRoute, false, trusted, Boolean(spec.nativeId));
        openCodeClosedProfile = profile.path;
        // D7: Below Trusted, start OpenCode from the empty `<profile>/launch` directory (v1 `opencode.ts:525-534`).
        // The real work folder is handed only via ACP `session/new` / `session/resume` / `session/load`.
        if (!trusted) {
          launchCwd = prepareOpenCodeLaunchDir(path.join(profile.path, 'launch'));
        }
        launchEnv = trusted
          ? openCodeTrustedEnvironment(this.env)
          : openCodeManagedEnvironment(this.env, profile.path, profile.root);
      }

      // Outside a checked managed launch, the caller must supply its own probe custody.
      if (!trusted && !checkedOpenCodePin) {
        const runIsolation = this.openCodeOpts?.runIsolationProbe ?? (async (bin: ResolvedBinary, cwd: string) => {
          try {
            const pin = await pinRuntimeBinary(bin, undefined, 'opencode');
            await verifyOpenCodeProjectIsolation(
              bin,
              pin,
              cwd,
              (home, probeRoot) => openCodeManagedConformanceEnvironment(this.env, home, probeRoot),
              {
                ...(this.openCodeOpts?.testOnlyLauncher ? { standIn: true as const } : {}),
                ...(this.openCodeOpts?.probeCustody ? { custody: this.openCodeOpts.probeCustody } : {}),
              },
            );
            return { verified: true };
          } catch (err) {
            return {
              verified: false,
              detail: (err as Error)?.message ?? 'OpenCode project isolation verification failed.',
            };
          }
        });
        const binKey = activeBin.path;
        let cached = this.openCodeIsolationCache.get(binKey, spec.cwd);
        if (!cached) {
          const probeRes = await runIsolation(activeBin, spec.cwd);
          cached = this.openCodeIsolationCache.set(binKey, spec.cwd, probeRes.verified, probeRes.detail);
        }
        if (!cached.verified) {
          throw Object.assign(
            new Error(`OpenCode project isolation verification failed: ${cached.detail ?? 'unverified'}. Nothing was sent.`),
            { code: 'OPENCODE_ISOLATION_FAILED' },
          );
        }
      }

      // D7: When no dataDir/profile is configured below Trusted, launch from an isolated per-session empty launch folder
      // rather than starting OpenCode inside `spec.cwd`. Cleaned up on failure, transport exit, and session close.
      if (!trusted && !openCodeClosedProfile) {
        const rawTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-opencode-launch-'));
        const realTemp = realPathOrUndefined(rawTemp) ?? path.resolve(rawTemp);
        openCodeTempLaunchRoot = realTemp;
        let cleaned = false;
        removeOpenCodeLaunchDir = () => {
          if (cleaned) return;
          cleaned = true;
          try { fs.rmSync(realTemp, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
        };
        try {
          launchCwd = prepareOpenCodeLaunchDir(path.join(realTemp, 'launch'));
        } catch (err) {
          removeOpenCodeLaunchDir();
          throw err;
        }
      }

      // Hand the tool bridge & route overlay to OpenCode via v1 `writeOpenCodeTurnConfiguration` (`codemode: false`).
      if (!trusted) {
        launchEnv.OPENCODE_CONFIG_PROJECT_DISABLE = 'true';
        launchEnv.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS = 'true';
      }
      const bridgeSpec = policyInput.toolBridge
        ? {
          name: policyInput.toolBridge.name,
          command: policyInput.toolBridge.command,
          args: [...policyInput.toolBridge.args],
          env: { ...policyInput.toolBridge.env },
          folder: policyInput.toolBridge.folder ?? (openCodeClosedProfile ?? ''),
        }
        : undefined;
      if (openCodeClosedProfile || bridgeSpec?.folder) {
        const overlayProfile = openCodeClosedProfile ?? bridgeSpec!.folder;
        try {
          const overlay = writeOpenCodeTurnConfiguration(overlayProfile, bridgeSpec, trusted ? undefined : verifiedRoute);
          removeOpenCodeTurnConfig = overlay.remove;
          launchEnv = {
            ...launchEnv,
            ...(overlay.path ? { OPENCODE_CONFIG: overlay.path } : {}),
            OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...titleOverride, ...(verifiedRoute ? providerConfiguration(verifiedRoute) : {}) }),
          };
        } catch (err) {
          removeOpenCodeLaunchDir();
          throw err;
        }
      }
    }

    const secrets = collectAcpSecrets(policyInput);
    const hideError = (text: string) => scrubAcpError(text, secrets, 200);
    const hideDiagnostic = (text: string) => scrubAcpError(text, secrets, 600);
    const args = this.dialect.buildArgs(policyInput);

    // K4: Pre-launch Grok `--version` + `--help` contract verification via v1 `GROK_CONTRACT` & `checkCommandLine`.
    // Fails closed BEFORE spawning the ACP transport when required restricting flags are missing or unreadable.
    if (this.dialect.key === 'grok') {
      const open = spec.confinement === 'trusted' || grokOpen(config);
      const { version, checks } = await this.grokHelpProbe.probe(activeBin, launchEnv);
      const turnCheck = checkCommandLine('grok', checks, args, GROK_CONTRACT, open);
      if (turnCheck.notices.length) {
        grokHelpNotice = `${helpNotices('grok', version, turnCheck)[0]}.`;
      }
    }

    // Spawn ONE persistent ACP transport for this session (reused across all turns!).
    let transport: AcpTransport;
    try {
      if (checkedOpenCodePin) { await checkedOpenCodePin.verify(); checkedOpenCodePin(); }
      transport = await this.transportFactory({
        dialect: this.dialect,
        bin: activeBin,
        cwd: launchCwd,
        args,
        env: launchEnv,
        sessionId: spec.sessionId,
        secrets,
        generation: sessionGeneration,
        isOrderlyCompletion: () => orderlyCompletion,
        ...(sessionJobs !== runtimeJobs ? { jobs: sessionJobs } : {}),
        ...(this.providerBroker ? { providerBroker: this.providerBroker } : {}),
      });
    } catch (err) {
      removeOpenCodeTurnConfig();
      removeOpenCodeLaunchDir();
      throw err;
    }

    const cleanupOnSetupFail = async () => {
      orderlyCompletion = false;
      removeOpenCodeTurnConfig();
      removeOpenCodeLaunchDir();
      await transport.close().catch(() => undefined);
    };

    const initCapabilities = this.dialect.key === 'opencode'
      ? { fs: { readTextFile: false, writeTextFile: false }, terminal: false, auth: { terminal: false }, _meta: { [CHILD_UPDATES]: true } }
      : { fs: { readTextFile: false, writeTextFile: false }, terminal: false };

    // A cold local Hermes process can spend over a minute importing its runtime. Share its existing
    // two-minute launch allowance across both requests, inside the supervised host's 135 s deadline.
    const hermesDeadline = this.dialect.key === 'local-hermes' ? performance.now() + 120_000 : undefined;
    const hermesTimeout = () => Object.assign(new Error('Hermes startup timed out. Nothing was sent. Check that Hermes starts and its gateway is ready, then retry the message.'), { code: 'TIMEOUT' });
    const setupTimeout = () => {
      if (hermesDeadline === undefined) return SETUP_TIMEOUT_MS;
      const remaining = Math.ceil(hermesDeadline - performance.now());
      if (remaining <= 0) throw hermesTimeout();
      return remaining;
    };
    let init: Record<string, unknown>;
    try {
      init = (await transport.request(
        'initialize',
        {
          protocolVersion: ACP_PROTOCOL,
          clientCapabilities: initCapabilities,
          clientInfo: { name: this.dialect.clientInfoName, version: this.dialect.clientInfoVersion },
        },
        setupTimeout(),
      )) as Record<string, unknown>;
    } catch (err) {
      await cleanupOnSetupFail();
      if (hermesDeadline !== undefined && (err as Error).message === 'initialize: no answer in time.') throw hermesTimeout();
      throw Object.assign(new Error(hideError((err as Error).message)), {
        code: (err as { code?: string }).code ?? 'UNAVAILABLE',
      });
    }

    if (init?.protocolVersion !== ACP_PROTOCOL) {
      await cleanupOnSetupFail();
      throw Object.assign(
        new Error(`${this.dialect.label} answered with ACP protocol ${String(init?.protocolVersion)}; expected ${ACP_PROTOCOL}. Nothing was sent.`),
        { code: 'UNSUPPORTED' },
      );
    }
    if (this.dialect.expectedAgentName) {
      const agentName = String((init.agentInfo as { name?: unknown } | undefined)?.name ?? '').toLowerCase();
      if (agentName !== this.dialect.expectedAgentName.toLowerCase()) {
        await cleanupOnSetupFail();
        throw Object.assign(
          new Error(`${this.dialect.label} did not identify itself as ${this.dialect.expectedAgentName} (reported "${agentName.slice(0, 40)}"). Nothing was sent.`),
          { code: 'UNSUPPORTED' },
        );
      }
    }

    // Resolve MCP servers (including Hermes 16-server/64 KB cap & empty-bridge retention workaround on resume).
    let mcpRes;
    try {
      mcpRes = this.dialect.resolveMcpServers(
        policyInput,
        init,
        this.dialect.key === 'local-hermes' ? this.hermesRetentionGuard : undefined,
      );
    } catch (err) {
      await cleanupOnSetupFail();
      throw err;
    }

    const agentCaps = init.agentCapabilities as {
      sessionCapabilities?: { resume?: unknown };
      loadSession?: unknown;
      _meta?: Record<string, unknown>;
    } | undefined;
    const openCodeChildUpdates = this.dialect.key === 'opencode' && agentCaps?._meta?.[CHILD_UPDATES] === true;

    const openMethod = spec.nativeId
      ? this.dialect.resumeMethodPreference.find((m) =>
        m === 'session/resume' ? Boolean(agentCaps?.sessionCapabilities?.resume) : m === 'session/load',
      ) ?? 'session/load'
      : 'session/new';

    const openParams = spec.nativeId
      ? {
        sessionId: spec.nativeId,
        cwd: spec.cwd,
        mcpServers: mcpRes.servers,
        ...(this.dialect.key === 'opencode' ? { additionalDirectories: [] } : {}),
      }
      : {
        cwd: spec.cwd,
        mcpServers: mcpRes.servers,
        ...(this.dialect.key === 'opencode' ? { additionalDirectories: [] } : {}),
      };

    let opened: Record<string, unknown> | null;
    try {
      if (checkedOpenCodePin) await checkedOpenCodePin.verify();
      opened = (await transport.request(openMethod, openParams, setupTimeout())) as Record<string, unknown> | null;
      if (checkedOpenCodePin) await checkedOpenCodePin.verify();
    } catch (err) {
      await cleanupOnSetupFail();
      const rawErr = err as Error & { code?: string };
      if (hermesDeadline !== undefined && rawErr.message === `${openMethod}: no answer in time.`) throw hermesTimeout();
      const cleaned = withSignal(
        Object.assign(new Error(hideError(rawErr.message)), { code: rawErr.code ?? 'PROVIDER_REFUSED' }),
        scrubAcpSignal(signalOf(rawErr) ?? rpcSignal({ message: rawErr.message }), secrets),
      );
      throw cleaned;
    }

    if (spec.nativeId && opened === null) {
      await cleanupOnSetupFail();
      throw Object.assign(
        new Error(`${this.dialect.label} no longer has session ${spec.nativeId}. Nothing was sent.`),
        { code: 'CONFLICT' },
      );
    }

    const acpSessionId = spec.nativeId ?? (typeof opened?.sessionId === 'string' ? opened.sessionId : undefined);
    if (!acpSessionId || !SESSION_ID_RE.test(acpSessionId)) {
      await cleanupOnSetupFail();
      throw Object.assign(
        new Error(`${this.dialect.label} did not report a valid session identity. Nothing was sent.`),
        { code: 'UNAVAILABLE' },
      );
    }
    if (spec.nativeId && typeof opened?.sessionId === 'string' && opened.sessionId !== spec.nativeId) {
      await cleanupOnSetupFail();
      throw Object.assign(
        new Error(`${this.dialect.label} opened a different session than requested. Nothing was sent.`),
        { code: 'CONFLICT' },
      );
    }

    let hermesModel = this.dialect.key === 'local-hermes'
      && typeof (opened?.models as { currentModelId?: unknown } | undefined)?.currentModelId === 'string'
      ? (opened!.models as { currentModelId: string }).currentModelId
      : undefined;
    const hermesDataDir = this.dataDir;

    // Record Grok sandbox profile under the bound native ID too (persisted to disk when dataDir is set).
    if (this.dialect.key === 'grok') {
      this.grokSandboxGuard.record(acpSessionId, grokSandboxProfileFor(config, spec.confinement));
    }
    // Record Hermes MCP handoff under the bound native ID too (persisted to disk when dataDir is set).
    if (this.dialect.key === 'local-hermes' && mcpRes.servers.length > 0 && !mcpRes.usedEmptyBridge) {
      this.hermesRetentionGuard.markHanded(acpSessionId);
    }

    // Verify initial mode against dialect's allowedModes.
    const modesObj = opened?.modes as { currentModeId?: unknown; availableModes?: Array<{ id?: unknown }> } | undefined;
    const currentMode = typeof modesObj?.currentModeId === 'string'
      ? modesObj.currentModeId
      : this.dialect.key === 'opencode'
        ? configValue(opened, 'mode')
        : undefined;
    const reportedModes = Array.isArray(modesObj?.availableModes)
      ? modesObj.availableModes.map((m) => m?.id).filter((id): id is string => typeof id === 'string')
      : [];
    if (currentMode && !this.dialect.allowedModes.some((m) => m.toLowerCase() === currentMode.toLowerCase())) {
      await cleanupOnSetupFail();
      throw Object.assign(
        new Error(`${this.dialect.label} reported unsafe mode "${currentMode.slice(0, 40)}"; allowed modes: ${this.dialect.allowedModes.join(', ')}. Nothing was sent.`),
        { code: 'FORBIDDEN' },
      );
    }

    // Opening an actual session is when Hermes supplies its picker. Never open one for discovery.
    // A saved selection must still be offered by this gateway before the first prompt, including on resume.
    if (this.dialect.key === 'local-hermes') {
      const picker = parseHermesModels(opened?.models);
      if (hermesDataDir) recordHermesModels(hermesDataDir, picker ?? { models: [] });
      const wanted = config.model.startsWith(HERMES_MODEL_PREFIX) && config.model !== HERMES_DEFAULT_MODEL
        ? config.model.slice(HERMES_MODEL_PREFIX.length) : undefined;
      if (wanted !== undefined) {
        if (!picker?.models.some(m => m.id === wanted)) {
          await cleanupOnSetupFail();
          throw Object.assign(new Error('Hermes did not list the selected model. Choose an available model or use the Hermes profile default. Nothing was sent.'), { code: 'UNAVAILABLE' });
        }
        const reported = configValue(opened, 'model');
        if (wanted !== picker.current || (reported !== undefined && wanted !== reported)) {
          try {
            if (reported !== undefined) {
              const changed = await transport.request('session/set_config_option', { sessionId: acpSessionId, configId: 'model', value: wanted }, setupTimeout());
              if (configValue(changed, 'model') !== wanted) throw new Error('Different model');
            } else {
              // Older ACP pickers have only session/set_model, whose success response is empty.
              await transport.request('session/set_model', { sessionId: acpSessionId, modelId: wanted }, setupTimeout());
            }
          } catch {
            await cleanupOnSetupFail();
            throw Object.assign(new Error('Hermes could not confirm the selected model. Check the model in Hermes before retrying. Nothing was sent.'), { code: 'CONFLICT' });
          }
          hermesModel = wanted;
          if (hermesDataDir) recordHermesModels(hermesDataDir, { ...picker, current: wanted });
        }
      }
    }

    // OpenCode: model & effort set with strict read-back verification (matching v1 `opencode.ts:758`).
    const expectedOpenCodeOptions = new Map<string, string>();
    if (this.dialect.key === 'opencode') {
      const requestedModel = config.model && config.model !== 'default' ? config.model : undefined;
      for (const [configId, value] of [['model', requestedModel], ['effort', config.effort]] as const) {
        if (!value) continue;
        let changed: unknown;
        try {
          changed = await transport.request('session/set_config_option', { sessionId: acpSessionId, configId, value }, SETUP_TIMEOUT_MS);
        } catch (err) {
          await cleanupOnSetupFail();
          throw Object.assign(
            new Error(`OpenCode refused setting ${configId}="${value}": ${hideError((err as Error).message)}. Nothing was sent.`),
            { code: 'CONFLICT' },
          );
        }
        if (configValue(changed, configId) !== value) {
          await cleanupOnSetupFail();
          throw Object.assign(
            new Error(`OpenCode did not read back the requested ${configId} option ("${value}"). Nothing was sent.`),
            { code: 'CONFLICT' },
          );
        }
        expectedOpenCodeOptions.set(configId, value);
      }
    }

    // Persistent session turn state.
    const dialect = this.dialect;
    const approvals = dialect.effectiveApprovals(config, spec.confinement);
    const reviewOnly = dialect.isReviewOnly(config, spec.confinement);
    const closedPaths = [
      ...dialect.closedPaths(policyInput),
      ...(openCodeClosedProfile ? [openCodeClosedProfile] : []),
      ...(openCodeTempLaunchRoot ? [openCodeTempLaunchRoot] : []),
    ];

    let closed = false;
    let transportAlive = true;
    let currentTurn: {
      readonly operationId: string;
      readonly sink: ProviderTurnSink;
      readonly vaultWrite?: { readonly path: string; readonly writer?: VaultNoteWriter };
      submitted: boolean;
      receivedActivity: boolean;
      acknowledged: boolean;
      cancelled: boolean;
      modeStopReason?: string;
      textOut: string;
      readonly refusedCalls: Set<string>;
      readonly calls: Map<string, { kind?: string; paths: string[] }>;
      readonly settleDisconnect: (err: Error) => void;
    } | undefined;
    let grokHelpNoticeEmitted = false;
    let siblingsHandedOff = false;
    const pendingControls = new Map<string, PendingControl & { readonly childId?: string }>();
    // OpenCode descendant session lineage tracking (reusing v1 `opencode.ts` `childSession`/`sameChild`/`childMarker`).
    const openCodeChildren = new Map<string, ChildSession & { open: boolean }>();
    const activeOpenCodeChild = (id: string): (ChildSession & { open: boolean }) | undefined => {
      const child = openCodeChildren.get(id);
      if (!child?.open) return undefined;
      let link = child;
      while (link.depth > 1) {
        const parent = openCodeChildren.get(link.parentID);
        if (!parent?.open || parent.depth !== link.depth - 1) return undefined;
        link = parent;
      }
      return link.parentID === acpSessionId ? child : undefined;
    };
    const hasOpenCodeChildNamespace = (id: string): boolean => {
      if (NATIVE_CHILD_TOOL_NAMESPACE.test(id)) return true;
      const sep = id.indexOf(':');
      if (sep < 0) return false;
      const ns = id.slice(0, sep);
      return ns === acpSessionId || openCodeChildren.has(ns);
    };
    const ownsOpenCodeChild = (child: ChildSession, callId: unknown): boolean => {
      const prefix = `${child.id}:`;
      if (child.id === acpSessionId || !isToolCallId(callId) || !callId.startsWith(prefix)) return false;
      const suffix = callId.slice(prefix.length);
      if (!suffix || suffix.startsWith(prefix) || hasOpenCodeChildNamespace(suffix)) return false;
      if (!openCodeChildUpdates) return child.depth === 1 && child.parentID === acpSessionId;
      const known = activeOpenCodeChild(child.id);
      return Boolean(known && sameChild(known, child));
    };

    const settlePendingControls = (reason: string, onlyClosedChildren = false) => {
      for (const [reqId, pending] of [...pendingControls]) {
        if (onlyClosedChildren && (!pending.childId || activeOpenCodeChild(pending.childId))) continue;
        pendingControls.delete(reqId);
        pending.cancel(reason);
      }
    };

    const respondControlForSession = async (
      response: ProviderControlResponse,
    ): Promise<{ readonly accepted: boolean; readonly state: 'sent' | 'resolved' }> => {
      assertControlScope(response, spec.sessionId, currentTurn?.operationId);
      const pending = pendingControls.get(response.requestId);
      if (!pending) {
        throw Object.assign(
          new Error(`Control request '${response.requestId}' is no longer pending on session '${spec.sessionId}'.`),
          { code: 'STALE' },
        );
      }
      pendingControls.delete(response.requestId);
      return pending.resolve(response);
    };

    // Wire persistent JSON-RPC request & notification handlers once for the lifetime of the session.
    transport.onRequest((rid, method, rawParams) => {
      if (currentTurn?.submitted) currentTurn.receivedActivity = true;
      if (method !== 'session/request_permission') {
        void transport.refuse(rid, -32601, `${method} is not offered by Lattice Aspect.`).catch(() => undefined);
        return;
      }
      const turn = currentTurn;
      const params = (rawParams ?? {}) as {
        sessionId?: unknown;
        toolCall?: AcpToolCall & { questions?: readonly RuntimeQuestion[]; _meta?: Record<string, unknown> };
        options?: AcpPermissionOption[];
        kind?: unknown;
        questions?: readonly RuntimeQuestion[];
        _meta?: Record<string, unknown>;
      };
      const options = Array.isArray(params.options) ? params.options : [];
      const selectAllow = () => (dialect.key === 'opencode' ? openCodeOnce(options) : pickOption(options, 'allow'));
      const selectReject = () => (dialect.key === 'opencode' ? openCodeReject(options) : pickOption(options, 'reject'));
      const sendAnswer = (optionId: string | undefined, answers?: Readonly<Record<string, readonly string[]>>) => {
        const outcome = optionId
          // LIVE-ASSUMPTION (LIVE-CHECK-3-AGY-ACP): interactive question answers carried in `outcome.answers`.
          ? { outcome: 'selected', optionId, ...(answers ? { answers } : {}) }
          : { outcome: 'cancelled' };
        void transport.respond(rid, { outcome }).catch(() => undefined);
      };

      const tool = params.toolCall ?? {};
      const openCodeChild = dialect.key === 'opencode' ? childMarker(tool._meta, params._meta) : undefined;
      if (!turn || !turn.submitted || turn.cancelled || params.sessionId !== acpSessionId || openCodeChild === false) {
        sendAnswer(undefined);
        return;
      }
      if (dialect.key === 'opencode') {
        if (!isToolCallId(tool.toolCallId) || (openCodeChild ? !ownsOpenCodeChild(openCodeChild, tool.toolCallId) : hasOpenCodeChildNamespace(tool.toolCallId))) {
          sendAnswer(undefined);
          return;
        }
      }

      const kind = typeof tool.kind === 'string' ? tool.kind : 'other';
      const title = typeof tool.title === 'string' ? hideDiagnostic(tool.title).slice(0, 160) : 'A tool call';
      const callId = typeof tool.toolCallId === 'string' ? tool.toolCallId.slice(0, 120) : `call-${randomUUID().slice(0, 8)}`;

      const refuse = (why: string) => {
        turn.refusedCalls.add(callId);
        turn.sink.emit({ kind: 'diagnostic', level: 'info', text: `Refused without asking: ${title}. ${why}` });
        sendAnswer(selectReject());
      };
      const allow = (why: string) => {
        const once = selectAllow();
        if (!once) return refuse(`${dialect.label} offered no one-time approval for it.`);
        turn.sink.emit({ kind: 'diagnostic', level: 'info', text: `Approved by Lattice Aspect without asking: ${title}. ${why}` });
        sendAnswer(once);
      };

      // Interactive question support (e.g., Antigravity ACP interactive questions).
      const questions = params.questions ?? tool.questions;
      if ((params.kind === 'question' || (Array.isArray(questions) && questions.length > 0)) && dialect.capabilities.interactiveQuestions) {
        const reqId = randomUUID();
        const req: ProviderControlRequest = {
          requestId: reqId,
          sessionId: spec.sessionId,
          operationId: turn.operationId,
          kind: 'question',
          title: `${dialect.label}: ${title}`,
          detail: `Answer question from ${dialect.label}.`,
          scope: spec.cwd,
          decisions: ['allow-once', 'cancel'],
          ...(Array.isArray(questions) ? { questions } : {}),
          createdAt: new Date().toISOString(),
        };
        const resolver = async (resp: ProviderControlResponse) => {
          const opt = resp.decision === 'allow-once' ? selectAllow() ?? 'answer' : undefined;
          sendAnswer(opt, resp.answers);
          turn.sink.emit({ kind: 'control_resolved', requestId: reqId, decision: resp.decision, receipt: `sent:${resp.decision}` });
          return { accepted: true, state: 'sent' as const };
        };
        if (pendingControls.has(reqId)) {
          turn.sink.emit({ kind: 'diagnostic', level: 'error', text: 'The second request was refused because its ID is already pending.' });
          sendAnswer(undefined);
          return;
        }
        pendingControls.set(reqId, {
          requestId: reqId,
          toolCallId: callId,
          resolve: resolver,
          cancel: () => sendAnswer(undefined),
        });
        turn.sink.emit({ kind: 'control_request', request: req });
        turn.sink.requestControl?.(req, (response) => {
          assertControlScope(response, spec.sessionId, turn.operationId, reqId);
          return respondControlForSession(response);
        });
        return;
      }

      // Direct Lattice bridge tool call recognition (never matches OpenCode Code Mode `execute`!).
      const isOpenCodeCodeMode = dialect.key === 'opencode' && tool.name === 'execute';
      if (!isOpenCodeCodeMode && policyInput.toolBridge && policyInput.hostTools?.length) {
        const bridgeSpec = {
          toolBridge: {
            name: policyInput.toolBridge.name,
            command: policyInput.toolBridge.command,
            args: [...policyInput.toolBridge.args],
            env: { ...policyInput.toolBridge.env },
            folder: policyInput.toolBridge.folder ?? '',
          },
          hostTools: { specs: policyInput.hostTools.map((name) => ({ name })) as never, call: undefined as never },
        };
        const own = dialect.key === 'opencode'
          ? openCodeBridgeToolOf(tool, bridgeSpec)
          : bridgeToolOf(tool, bridgeSpec);
        if (own) {
          allow(`It calls ${own}, one of Lattice Aspect's own turn-scoped tools (${policyInput.toolBridge.name}).`);
          return;
        }
      }

      if (kind === 'fetch') {
        if (dialect.allowsFetch(config, spec.confinement)) allow('Its network is On.');
        else refuse('Its network stays off.');
        return;
      }

      if (reviewOnly && !REVIEW_KINDS.has(kind)) {
        refuse('This agent reviews only (Review role): it may read and search, nothing else.');
        return;
      }

      const scope = acpScope({ cwd: spec.cwd, config, attachmentRoots: spec.attachmentRoots ? [...spec.attachmentRoots] : undefined }, !reviewOnly);
      const decided = acpAnswer({
        approvals,
        kind,
        locations: tool.locations,
        rawInput: tool.rawInput,
        roots: scope.roots,
        readRoots: scope.readRoots,
        protectedRoots: policyInput.protectedRoots ? [...policyInput.protectedRoots] : undefined,
        searchProtected: policyInput.searchProtected,
        vaultRead: policyInput.vaultRead,
        vaultWrite: turn.vaultWrite ?? policyInput.vaultWrite,
        closed: closedPaths,
        home: this.home,
        writes: !reviewOnly,
        modes: { allowed: dialect.allowedModes, known: reportedModes },
        options,
      });

      if (decided.answer === 'refuse') {
        refuse(decided.why);
        return;
      }
      if (!selectAllow()) {
        refuse(`${dialect.label} offered no one-time approval for it.`);
        return;
      }
      // OpenCode Code Mode (`execute`) ALWAYS surfaces to the human unless Trusted!
      if (decided.answer === 'allow' && (!isOpenCodeCodeMode || approvals === 'trusted')) {
        allow(decided.why);
        return;
      }

      // Surface interactive approval card (NO app-imposed timeout!).
      const reqId = randomUUID();
      const extraNote = decided.answer === 'ask' ? decided.note : undefined;
      const described = dialect.describeApproval({ tool, kind, options, detailNote: extraNote }, spec.cwd);
      const parts = acpRequestParts(tool, kind, described.detail);
      const decisions: readonly RuntimeDecision[] = ['allow-once', 'deny', 'cancel'];
      const req: ProviderControlRequest = {
        requestId: reqId,
        sessionId: spec.sessionId,
        operationId: turn.operationId,
        kind: 'approval',
        title: `${dialect.label}: ${title}`,
        detail: described.detail,
        scope: spec.cwd,
        decisions,
        ...(parts ? { parts } : {}),
        args: {
          ...(tool.rawInput && typeof tool.rawInput === 'object' ? (tool.rawInput as Record<string, unknown>) : {}),
          ...(described.codeMode ? { _openCodeCodeMode: true } : {}),
        },
        createdAt: new Date().toISOString(),
      };

      const resolver = async (resp: ProviderControlResponse) => {
        if (resp.decision !== 'allow-once') {
          turn.refusedCalls.add(callId);
        }
        const chosen = resp.decision === 'allow-once'
          ? selectAllow()
          : resp.decision === 'deny'
            ? selectReject()
            : undefined;
        sendAnswer(chosen);
        turn.sink.emit({ kind: 'control_resolved', requestId: reqId, decision: resp.decision, receipt: `sent:${resp.decision}` });
        return { accepted: true, state: 'sent' as const };
      };

      if (pendingControls.has(reqId)) {
        turn.sink.emit({ kind: 'diagnostic', level: 'error', text: 'The second request was refused because its ID is already pending.' });
        sendAnswer(undefined);
        return;
      }
      pendingControls.set(reqId, {
        requestId: reqId,
        toolCallId: callId,
        ...(openCodeChild ? { childId: openCodeChild.id } : {}),
        resolve: resolver,
        cancel: () => {
          turn.refusedCalls.add(callId);
          sendAnswer(undefined);
        },
      });
      turn.sink.emit({ kind: 'control_request', request: req });
      turn.sink.requestControl?.(req, (response) => {
        assertControlScope(response, spec.sessionId, turn.operationId, reqId);
        return respondControlForSession(response);
      });
    });

    transport.onNotification((method, rawParams) => {
      const turn = currentTurn;
      if (!turn || !turn.submitted) return;
      turn.receivedActivity = true;

      // OpenCode descendant session lifecycle notifications (reusing v1 `opencode.ts` lineage logic).
      if (dialect.key === 'opencode' && method === CHILD_UPDATE_METHOD) {
        const p = (rawParams ?? {}) as {
          rootSessionId?: unknown;
          childSessionId?: unknown;
          parentSessionId?: unknown;
          depth?: unknown;
          type?: unknown;
          status?: unknown;
          update?: AcpUpdate & { _meta?: Record<string, unknown> };
          _meta?: Record<string, unknown>;
        };
        if (!openCodeChildUpdates || turn.cancelled || p.rootSessionId !== acpSessionId) return;
        const child = childSession({ id: p.childSessionId, parentID: p.parentSessionId, depth: p.depth });
        if (!child || child.id === acpSessionId) return;
        if (p.type === 'update') {
          const u = p.update;
          const marker = childMarker(u?._meta, p._meta);
          if (marker && sameChild(child, marker) && ownsOpenCodeChild(child, u?.toolCallId) && (u?.sessionUpdate === 'tool_call' || u?.sessionUpdate === 'tool_call_update')) {
            const id = String(u.toolCallId).slice(0, 120);
            const title = typeof u.title === 'string' ? hideDiagnostic(u.title).slice(0, 160) : 'child tool';
            const status = String(u.status ?? (u.sessionUpdate === 'tool_call' ? 'pending' : ''));
            const phase = status === 'completed' || status === 'failed' ? 'result' : 'call';
            if (u.sessionUpdate === 'tool_call_update' && phase === 'call') return;
            const wasRefused = turn.refusedCalls.has(id);
            turn.sink.emit({
              kind: 'tool',
              phase,
              callId: id,
              tool: title,
              ...(phase === 'result' ? { success: wasRefused ? false : status === 'completed' } : {}),
              ...(wasRefused ? { text: 'Refused by Lattice Aspect' } : {}),
            });
          }
          return;
        }
        if (p.type !== 'status' || childMarker(undefined, p._meta) === false) return;
        const prior = openCodeChildren.get(child.id);
        if (p.status === 'created') {
          const parentDepth = child.parentID === acpSessionId ? 0 : activeOpenCodeChild(child.parentID)?.depth;
          if (parentDepth === undefined || child.depth !== parentDepth + 1) return;
          if (!prior) {
            if (openCodeChildren.size < MAX_CHILDREN) openCodeChildren.set(child.id, { ...child, open: true });
            return;
          }
          if (sameChild(prior, child)) return;
        } else {
          if (p.status !== 'completed' && p.status !== 'failed' && p.status !== 'interrupted') return;
          if (prior && !sameChild(prior, child)) return;
          if (!prior) {
            if (openCodeChildren.size < MAX_CHILDREN) openCodeChildren.set(child.id, { ...child, open: false });
            return;
          }
        }
        prior.open = false;
        settlePendingControls('The OpenCode child session no longer owns this request.', true);
        return;
      }

      if (method !== 'session/update') return;
      const params = (rawParams ?? {}) as { sessionId?: unknown; update?: AcpUpdate & { currentModeId?: unknown; configOptions?: unknown; _meta?: Record<string, unknown> }; _meta?: Record<string, unknown> };
      if (params.sessionId !== acpSessionId) return;
      const u = params.update ?? {};
      const kind = String(u.sessionUpdate ?? '');

      // OpenCode: mid-turn config option tamper detection (matching v1 `opencode.ts:713-719`).
      if (dialect.key === 'opencode' && kind === 'config_option_update') {
        const opts = u.configOptions;
        const changed = (id: string, expected: string | undefined) =>
          Array.isArray(opts) && opts.some((o) => o && typeof o === 'object' && (o as { id?: unknown }).id === id && (o as { currentValue?: unknown }).currentValue !== expected);
        const stale = !Array.isArray(opts)
          || [...expectedOpenCodeOptions].some(([id, value]) => changed(id, value))
          || (currentMode !== undefined && changed('mode', currentMode));
        if (stale) {
          const reason = 'OpenCode changed a configured option during the active turn; cancellation was requested.';
          turn.modeStopReason = reason;
          turn.cancelled = true;
          turn.sink.emit({ kind: 'diagnostic', level: 'error', text: reason });
          settlePendingControls(reason);
          void transport.notify('session/cancel', { sessionId: acpSessionId }).catch(() => undefined);
        }
        return;
      }

      // Mid-turn mode switch guard (K1 for Grok, H2 for Hermes, O4 for OpenCode).
      if (kind === 'current_mode_update' && typeof u.currentModeId === 'string') {
        const nextMode = u.currentModeId;
        if (!dialect.allowedModes.some((m) => m.toLowerCase() === nextMode.toLowerCase())) {
          const reason = `${dialect.label} switched to disallowed mode "${nextMode.slice(0, 40)}" during the turn; stopping turn.`;
          turn.modeStopReason = reason;
          turn.cancelled = true;
          turn.sink.emit({ kind: 'diagnostic', level: 'error', text: reason });
          settlePendingControls(reason);
          void transport.notify('session/cancel', { sessionId: acpSessionId }).catch(() => undefined);
        }
        return;
      }

      if (kind === 'agent_message_chunk') {
        const c = u.content as { type?: unknown; text?: unknown } | undefined;
        if (c && c.type === 'text' && typeof c.text === 'string' && c.text) {
          if (!turn.acknowledged) {
            turn.acknowledged = true;
            turn.sink.acknowledged?.(`${acpSessionId}:${turn.operationId}`);
          }
          const text = dialect.key === 'local-hermes' ? hermesTextDelta(turn.textOut, c.text) : c.text;
          turn.textOut += text;
          turn.sink.emit({ kind: 'text', text, delta: true });
        }
        return;
      }

      if (kind === 'tool_call' || kind === 'tool_call_update') {
        if (!turn.acknowledged) {
          turn.acknowledged = true;
          turn.sink.acknowledged?.(`${acpSessionId}:${turn.operationId}`);
        }
        const id = typeof u.toolCallId === 'string' ? u.toolCallId.slice(0, 120) : `tool-${randomUUID().slice(0, 8)}`;
        const title = typeof u.title === 'string' ? hideDiagnostic(u.title).slice(0, 160) : 'tool';
        const status = String(u.status ?? (kind === 'tool_call' ? 'pending' : ''));
        const phase = status === 'completed' || status === 'failed' ? 'result' : 'call';
        if (kind === 'tool_call_update' && phase === 'call') return;

        const record = acpCallRecord(u);
        const before = turn.calls.get(id);
        const toolKind = typeof u.kind === 'string' ? u.kind.slice(0, 40) : before?.kind;
        const named = acpRequestPaths(String(u.kind ?? ''), u.locations, u.rawInput, spec.cwd).paths.slice(0, 32);
        const told = toolKind && WRITE_KINDS.has(toolKind) && !named.length && !before?.paths.length ? outputFiles(record.output) : [];
        const paths = toolKind && FILE_KINDS.has(toolKind)
          ? [...new Set([...(before?.paths ?? []), ...named, ...told])].slice(0, 32)
          : [];
        turn.calls.set(id, { ...(toolKind ? { kind: toolKind } : {}), paths });

        // A4: Remember refused tool calls across later status updates so they never appear applied!
        const wasRefused = turn.refusedCalls.has(id);
        const success = wasRefused ? false : status === 'completed';

        // A failed patch still has a tool result, but it does not establish a file change.
        if (toolKind && WRITE_KINDS.has(toolKind) && success && paths.length) {
          turn.sink.emit({ kind: 'change', summary: title, paths });
        }
        turn.sink.emit({
          kind: 'tool',
          phase,
          callId: id,
          tool: title,
          ...(record.rawInput ? { args: record.rawInput } : {}),
          ...(phase === 'result' ? { success } : {}),
          ...(wasRefused ? { text: 'Refused by Lattice Aspect' } : record.output ? { text: hideDiagnostic(record.output) } : {}),
        });
        return;
      }

      if (kind === 'usage_update') {
        const used = typeof u.used === 'number' ? u.used : undefined;
        turn.sink.emit({ kind: 'usage', ...(used !== undefined ? { inputTokens: used } : {}) });
      }
    });

    const handoffOpenCodeKeptSiblings = async (): Promise<void> => {
      if (dialect.key !== 'opencode' || siblingsHandedOff) return;
      siblingsHandedOff = true;
      if (!orderlyCompletion) {
        openCodeJobs.force(sessionGeneration);
        openCodeJobs.releaseHeld(sessionGeneration);
        return;
      }
      const held = openCodeJobs.heldFor(sessionGeneration);
      if (!held.length || !onOpenCodeKeptSiblings) return;
      const childSessions: ChildSession[] = [...openCodeChildren.values()].map(({ id, parentID, depth }) => ({
        id,
        parentID,
        depth,
      }));
      const handoff: OpenCodeKeptSiblingsHandoff = {
        sessionId: spec.sessionId,
        generation: sessionGeneration,
        cwd: spec.cwd,
        held,
        childSessions,
        claim: () => openCodeJobs.claimHeld(sessionGeneration),
        release: () => openCodeJobs.releaseHeld(sessionGeneration),
        forceEnd: async () => {
          openCodeJobs.force(sessionGeneration);
          await openCodeJobs.endJob(sessionGeneration, { adopt: true }).catch(() => undefined);
          openCodeJobs.releaseHeld(sessionGeneration);
        },
      };
      try {
        await onOpenCodeKeptSiblings(handoff);
      } catch {
        // Fail safe if caller handoff throws: never leave an unclaimed held job untracked.
        openCodeJobs.releaseHeld(sessionGeneration);
      }
    };

    transport.onClose((err) => {
      transportAlive = false;
      if (currentTurn) {
        orderlyCompletion = false;
        if (dialect.key === 'opencode') openCodeJobs.force(sessionGeneration);
      }
      removeOpenCodeTurnConfig();
      removeOpenCodeLaunchDir();
      settlePendingControls('The ACP transport closed before an answer.');
      currentTurn?.settleDisconnect(err);
      if (dialect.key === 'opencode' && !currentTurn && !closed) {
        void handoffOpenCodeKeptSiblings().catch(() => undefined);
      }
    });

    const session: ProviderSession = {
      sessionId: spec.sessionId,
      provider: this.id,
      ...(this.localBackend ? { localBackend: this.localBackend } : {}),
      lifecycle: 'persistent',
      visibility: spec.visibility,
      ...(spec.accountIdentity ? { accountIdentity: spec.accountIdentity } : {}),
      nativeId: acpSessionId,
      capabilities: this.capabilities,

      async dispatchTurn(input: ProviderTurnInput, sink: ProviderTurnSink): Promise<ProviderTurnResult> {
        if (closed) {
          throw Object.assign(new Error(`Session '${spec.sessionId}' is closed.`), { code: 'SESSION_CLOSED' });
        }
        if (!transportAlive) {
          throw Object.assign(new Error(`${dialect.label} persistent ACP transport is closed.`), { code: 'TRANSPORT_CLOSED' });
        }
        if (currentTurn) {
          throw Object.assign(new Error(`Session '${spec.sessionId}' already has an active turn '${currentTurn.operationId}'.`), { code: 'TURN_IN_FLIGHT' });
        }

        const extInput = input as ExtendedAcpTurnInput;
        // D1: Turn-scoped `images` and `context` come strictly from turn input — never fall back to `spec` (Turn 1).
        const directImages = extInput.images;
        if (directImages?.length) {
          throw Object.assign(
            new Error(`${dialect.label} does not take images here. Nothing was sent.`),
            { code: 'UNSUPPORTED' },
          );
        }

        const effectiveContext = extInput.context;
        const combinedText = [effectiveContext?.text, input.text].filter(Boolean).join('\n\n');
        if (combinedText.length > MAX_TEXT) {
          throw Object.assign(
            new Error(`The message is too long for ${dialect.label}. Nothing was sent.`),
            { code: 'TOO_LARGE' },
          );
        }

        const turnVaultWrite = mergeVaultWrite(extInput.vaultWrite, policyInput.vaultWrite);

        sink.identified?.(acpSessionId, { hostTools: spec.hostTools });
        if (grokHelpNotice && !grokHelpNoticeEmitted) {
          grokHelpNoticeEmitted = true;
          sink.emit({ kind: 'diagnostic', level: 'info', text: grokHelpNotice });
        }

        // A5: Gate inline images strictly by `promptCapabilities.image` and 2 MB ACP transport budget.
        const attachmentImgs = input.attachmentImages?.map((img) => ({ path: img.path, type: img.mimeType }));
        const shaped = acpPrompt(combinedText, attachmentImgs, init, dialect.label);
        if (shaped.note) {
          sink.emit({ kind: 'diagnostic', level: 'info', text: shaped.note });
        }
        if (mcpRes.leftOut.length) {
          sink.emit({
            kind: 'diagnostic',
            level: 'info',
            text: `Not handed to ${dialect.label}: ${mcpRes.leftOut.map((s) => `${s.name} (${s.transport})`).join(', ')}.`,
          });
        }

        let disconnectReject!: (err: Error) => void;
        const disconnectPromise = new Promise<never>((_resolve, reject) => {
          disconnectReject = reject;
        });
        // Prevent unhandled rejection when turn completes normally.
        disconnectPromise.catch(() => undefined);

        // O3: Mark non-orderly while a turn is active so mid-turn close/disconnect force-ends the OpenCode job.
        orderlyCompletion = false;
        const turnState = {
          operationId: input.operationId,
          sink,
          ...(turnVaultWrite ? { vaultWrite: turnVaultWrite } : {}),
          submitted: false,
          receivedActivity: false,
          acknowledged: false,
          cancelled: false,
          modeStopReason: undefined as string | undefined,
          textOut: '',
          refusedCalls: new Set<string>(),
          calls: new Map<string, { kind?: string; paths: string[] }>(),
          settleDisconnect: (err: Error) => disconnectReject(Object.assign(err, { _disconnected: true })),
        };
        currentTurn = turnState;

        try {
          if (checkedOpenCodePin) {
            // The service may have created or retired its executable link while we were idle.
            // Rehash on identity drift, then recheck cancellation and the exact stamp before the write.
            await checkedOpenCodePin.verify();
            if (turnState.cancelled) {
              return { operationId: input.operationId, state: 'interrupted', executionEnded: true, resourceState: 'resources_released' };
            }
            if (closed || !transportAlive) throw new Error('OpenCode closed before the message could be sent. Nothing was sent.');
            checkedOpenCodePin();
          }
          const promptPromise = transport.request(
            'session/prompt',
            { sessionId: acpSessionId, prompt: shaped.prompt },
            input.timeoutMs,
            () => { turnState.submitted = true; },
          ) as Promise<{ stopReason?: unknown; usage?: Record<string, unknown> }>;

          const result = await Promise.race([promptPromise, disconnectPromise]);
          const stop = typeof result?.stopReason === 'string' ? result.stopReason : '';
          if (result?.usage && typeof result.usage === 'object') {
            const u = result.usage;
            sink.emit({
              kind: 'usage',
              ...(typeof u.inputTokens === 'number' ? { inputTokens: u.inputTokens } : {}),
              ...(typeof u.outputTokens === 'number' ? { outputTokens: u.outputTokens } : {}),
              ...(typeof u.totalTokens === 'number' ? { totalTokens: u.totalTokens } : {}),
            });
            if (dialect.key === 'local-hermes' && hermesDataDir) {
              const parsedUsage = hermesUsage(u);
              if (parsedUsage) {
                try {
                  const file = hermesUsageFile(hermesDataDir);
                  fs.mkdirSync(path.dirname(file), { recursive: true });
                  const tmp = `${file}.${process.pid}.tmp`;
                  const record: HermesUsageRecord = {
                    observedAt: new Date().toISOString(),
                    ...(hermesModel ? { model: hermesModel } : {}),
                    usage: parsedUsage,
                  };
                  fs.writeFileSync(tmp, JSON.stringify(record));
                  fs.renameSync(tmp, file);
                } catch {
                  // Usage persistence is best-effort; never breaks turn completion.
                }
              }
            }
          }
          if (!turnState.acknowledged && KNOWN_ACP_FINISHED_STOPS.has(stop)) {
            turnState.acknowledged = true;
            sink.acknowledged?.(`${acpSessionId}:${input.operationId}`);
          }
          if (stop === 'max_tokens' || stop === 'max_turn_requests' || stop === 'refusal') {
            sink.emit({ kind: 'diagnostic', level: 'info', text: `${dialect.label} ended the turn: ${stop}.` });
          }
          settlePendingControls('The turn ended.');

          if (stop === 'cancelled') {
            orderlyCompletion = false;
            if (dialect.key === 'opencode') openCodeJobs.force(sessionGeneration);
            return {
              operationId: input.operationId,
              state: 'interrupted',
              nativeTurnId: `${acpSessionId}:${input.operationId}`,
              ...(turnState.textOut ? { text: turnState.textOut } : {}),
              ...(turnState.modeStopReason ? { error: turnState.modeStopReason } : {}),
              executionEnded: true,
              resourceState: 'resources_released',
            };
          }
          if (turnState.modeStopReason) {
            orderlyCompletion = false;
            if (dialect.key === 'opencode') openCodeJobs.force(sessionGeneration);
            return {
              operationId: input.operationId,
              state: 'unknown',
              nativeTurnId: `${acpSessionId}:${input.operationId}`,
              ...(turnState.textOut ? { text: turnState.textOut } : {}),
              error: `${turnState.modeStopReason} Cancellation was requested but no interrupted receipt was observed.`,
              executionEnded: false,
              resourceState: 'release_unconfirmed',
            };
          }
          if (!KNOWN_ACP_FINISHED_STOPS.has(stop)) {
            orderlyCompletion = false;
            if (dialect.key === 'opencode') openCodeJobs.force(sessionGeneration);
            return {
              operationId: input.operationId,
              state: 'unknown',
              nativeTurnId: `${acpSessionId}:${input.operationId}`,
              ...(turnState.textOut ? { text: turnState.textOut } : {}),
              error: stop
                ? `${dialect.label} ended the turn with unrecognized stop reason "${hideError(stop).slice(0, 60)}".`
                : `${dialect.label} ended the turn without a stop reason.`,
              executionEnded: false,
              resourceState: 'release_unconfirmed',
            };
          }
          // O3: Only an orderly completed turn may keep non-OpenCode job siblings (matching v1 `opencode.ts:787-788`).
          orderlyCompletion = !turnState.cancelled && !turnState.modeStopReason;
          if (dialect.key === 'opencode' && !orderlyCompletion) {
            openCodeJobs.force(sessionGeneration);
          }
          const leftRunning = dialect.key === 'opencode' && orderlyCompletion
            ? openCodeJobs.heldFor(sessionGeneration)
              .map((h) => h.command ?? (h.atExit.survivors ?? [])
                .map((p) => (p.executable ? path.basename(p.executable) : `pid:${p.pid}`))
                .join(', '))
              .filter(Boolean)
            : [];
          return {
            operationId: input.operationId,
            state: 'finished',
            nativeTurnId: `${acpSessionId}:${input.operationId}`,
            text: turnState.textOut,
            executionEnded: true,
            resourceState: 'resources_released',
            ...(leftRunning.length ? { leftRunning } : {}),
          };
        } catch (err) {
          settlePendingControls('The turn ended with an error.');
          orderlyCompletion = false;
          if (dialect.key === 'opencode') openCodeJobs.force(sessionGeneration);
          const e = err as Error & { _disconnected?: boolean; code?: string };
          // A1: ALWAYS scrub secrets BEFORE 200-char slicing!
          const scrubbedError = turnState.modeStopReason ?? hideError(e.message);
          const scrubbedSignal = turnState.modeStopReason ? undefined : scrubAcpSignal(signalOf(e), secrets);
          if (scrubbedSignal) {
            sink.emit({ kind: 'limit_signal', signal: scrubbedSignal });
          }

          // H4: keep the fence on disconnect, ambiguity or any sign of work after submission. Only a
          // correlated ACP authentication refusal before execution proves the prompt did not run.
          const signInRequired = turnState.submitted && !turnState.acknowledged && !turnState.cancelled
            && !turnState.modeStopReason && !e._disconnected && transportAlive && !closed && transport.isInitialAuthRefusal?.(e);
          // An exact initial ACP error is a failed reply, never proof the request was not sent.
          // For a private loopback OpenCode session only, end its owned job and require a positive
          // zero-member receipt plus transport exit. A concurrent update or cancellation keeps the fence.
          if (privateLocalModel && turnState.submitted && !signInRequired && !turnState.receivedActivity
              && !turnState.acknowledged && !turnState.cancelled && !turnState.modeStopReason
              && !e._disconnected && transportAlive && !closed && transport.isInitialInternalError?.(e)) {
            const end = await transport.forceEnd().catch(() => undefined);
            if (end?.ended && end.resourcesReleased && end.jobEndedEmpty && !turnState.receivedActivity
                && !turnState.cancelled && !closed) {
              transportAlive = false;
              return {
                operationId: input.operationId, state: 'failed',
                error: scrubbedError + ' The local OpenCode job ended. Review the project before retrying.',
                ...(scrubbedSignal ? { signal: scrubbedSignal } : {}),
                executionEnded: true, resourceState: 'resources_released',
              };
            }
          }
          if (turnState.submitted && !signInRequired) {
            const disconnectNote = dialect.key !== 'local-hermes' ? scrubbedError
              : e._disconnected ? `${dialect.label}'s viewer disconnected (${scrubbedError}); the turn may still be running in your Hermes gateway.`
              : hermesPromptError(scrubbedError, scrubbedSignal);
            return {
              operationId: input.operationId,
              state: dialect.disconnectState,
              nativeTurnId: `${acpSessionId}:${input.operationId}`,
              error: disconnectNote,
              ...(scrubbedSignal ? { signal: scrubbedSignal } : {}),
              executionEnded: false,
              resourceState: 'release_unconfirmed',
            };
          }

          return {
            operationId: input.operationId,
            state: 'failed',
            error: signInRequired ? `Sign in with ${dialect.label} before sending again. ${scrubbedError}` : scrubbedError,
            ...(scrubbedSignal ? { signal: scrubbedSignal } : {}),
            executionEnded: true,
            resourceState: 'resources_released',
          };
        } finally {
          currentTurn = undefined;
        }
      },

      async cancelTurn(operationId: string, opts?: { readonly cooperative?: boolean; readonly reason?: string }): Promise<CancelTurnResult> {
        const turn = currentTurn;
        if (!turn || turn.operationId !== operationId) {
          return {
            cancelled: false,
            cooperative: opts?.cooperative !== false,
            executionEnded: false,
            resourcesReleased: false,
            detail: `Unknown or inactive ${dialect.label} operation '${operationId}'; resource release unconfirmed (release_unconfirmed).`,
          };
        }
        turn.cancelled = true;
        orderlyCompletion = false;
        if (dialect.key === 'opencode') openCodeJobs.force(sessionGeneration);
        settlePendingControls(opts?.reason ?? 'Cancelled.');

        if (opts?.cooperative !== false) {
          await transport.notify('session/cancel', { sessionId: acpSessionId }).catch(() => undefined);
          return {
            cancelled: true,
            cooperative: true,
            executionEnded: false,
            resourcesReleased: false,
            detail: `${dialect.label} was asked cooperatively via session/cancel to stop the turn.`,
          };
        }

        const brokerBacked = isProviderBrokerJobs(sessionJobs) && sessionJobs.isRustOwned(sessionGeneration);
        await transport.notify('session/cancel', { sessionId: acpSessionId }).catch(() => undefined);
        const forced = await Promise.race([
          transport.forceEnd(),
          new Promise<{ readonly ended: boolean; readonly resourcesReleased: boolean; readonly detail?: string }>((resolve) =>
            setTimeout(() => resolve({ ended: false, resourcesReleased: false }), CANCEL_GRACE_MS),
          ),
        ]);
        if (!brokerBacked || (forced.ended && forced.resourcesReleased)) {
          transportAlive = false;
        }
        return {
          cancelled: forced.ended,
          cooperative: false,
          executionEnded: forced.ended,
          resourcesReleased: forced.resourcesReleased,
          detail: forced.ended
            ? `${dialect.label} process terminated.`
            : (forced.detail ?? `${dialect.label} process exit unconfirmed (release_unconfirmed).`),
        };
      },

      respondControl: respondControlForSession,

      ownedProcesses: (): readonly OwnedProcessIdentity[] => {
        if (closed || !transportAlive) return [];
        const list = transport.ownedProcesses?.() ?? [];
        return list.filter((p) => Number.isInteger(p.pid) && p.pid > 0 && Boolean(p.createdAt) && Boolean(p.executable));
      },

      close: async (): Promise<void> => {
        this.sessions.delete(spec.sessionId);
        if (closed) return;
        closed = true;
        if (currentTurn) {
          orderlyCompletion = false;
          if (dialect.key === 'opencode') openCodeJobs.force(sessionGeneration);
        }
        transportAlive = false;
        settlePendingControls('Session closed.');
        removeOpenCodeTurnConfig();
        removeOpenCodeLaunchDir();
        await transport.close().catch(() => undefined);
        await handoffOpenCodeKeptSiblings();
      },
    };

    this.sessions.set(spec.sessionId, { session, respondControl: respondControlForSession });
    return session;
  }

  async dispose(): Promise<void> {
    const entries = [...this.sessions.values()];
    this.sessions.clear();
    for (const entry of entries) {
      await entry.session.close('Driver disposed').catch(() => undefined);
    }
  }
}

export function createAcpDriver(options: AcpDriverOptions): AcpDriver {
  return new AcpDriver(options);
}

export type { AcpMcpServerDefinition, AcpToolBridgeConfig };
