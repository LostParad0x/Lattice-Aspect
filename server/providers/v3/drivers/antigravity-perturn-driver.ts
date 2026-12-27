import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { editingTools, runsTrusted } from '../../../../shared/access.js';
import type { ManagedConfig } from '../../../../shared/unified.js';
import { isInside } from '../../../lib/paths.js';
import { assertProcessScopeOpen } from '../../../lib/process-scope.js';
import { spawnArgs, type ResolvedBinary } from '../../common.js';
import {
  clearAntigravityCache,
  findAntigravityTranscript,
  readAntigravityThreads,
} from '../../../agents/antigravity-index.js';
import type { RuntimeSpec } from '../../../agents/managed/contract.js';
import {
  AGY_CONTRACT,
  agyAnsweredDespiteAttempt,
  agyStoredOutcomes,
  agyToolEvent,
  agyVersion,
  bridgeKey,
  removeBridgeFolder,
  restrictedServerFile,
  settingsFile,
  workspaceServers,
  writeBridgeFolder,
} from '../../../agents/managed/antigravity.js';
import {
  antigravityPaths,
  nebulaRestrictedSettings,
  nebulaRules,
  nebulaSessionSettings,
  projectHooks,
  PROCEED_MODE,
  rulesReason,
  safePermissionMode,
  type AntigravityPaths,
  type SessionSettings,
} from '../../../agents/managed/antigravity-settings.js';
import {
  checkCommandLine,
  declared,
  helpLists,
  missingFrom,
  parseHelp,
  probeChecks,
  requireVersion,
  uncheckedFor,
  unvaluedFrom,
  type CliChecks,
  type CliContract,
} from '../../../agents/managed/cli-checks.js';
import { agySignal } from '../../../agents/managed/limit-signals.js';
import { agyMcpFile, agyServers } from '../../../agents/managed/mcp-servers.js';
import { ownedProcess } from '../../../agents/managed/owned-process.js';
import { nestedProtectedRoots } from '../../../agents/managed/path-policy.js';
import { acpSecretValues, withoutSecrets } from '../../../agents/managed/acp-turn.js';
import { runtimeEnvironment } from '../../../agents/managed/runtime-environment.js';
import { type RuntimeJobs } from '../../../agents/managed/runtime-job.js';
import { spawnRuntime } from '../../../agents/managed/runtime-starter.js';
import type { OwnedProcessIdentity } from '../../../../shared/unified.js';
import { isProviderBrokerJobs, resolveProviderRuntimeJobs, type ProviderBrokerOptions } from './provider-broker.js';
import {
  narrowCapabilities,
  type CancelTurnResult,
  type ProviderCapabilities,
  type ProviderDriver,
  type ProviderSession,
  type ProviderTurnInput,
  type ProviderTurnResult,
  type ProviderTurnSink,
  type SessionOpenSpec,
} from '../contract.js';
import type { AcpToolBridgeConfig } from './acp-dialects.js';
import { missingBinary } from './missing-binary.js';

/**
 * First-class `per-turn` Antigravity (`agy`) driver (Requirement #2).
 *
 * Used automatically for `Project Restricted` confinement OR whenever the live `agy acp`
 * check (`LIVE-CHECK-3-AGY-ACP`) has not passed / is unavailable — and directly registerable
 * as a standalone `ProviderDriver` in `ProviderRegistry`.
 *
 * Real-turn fixes preserved from `server/agents/managed/antigravity.ts`:
 * - Exact v1 CLI invocation (`--output-format=stream-json --input-format=stream-json --print-timeout=0s`),
 *   including `--settings` per-session rules (`nebulaSessionSettings` / `nebulaRestrictedSettings`)
 *   and `--disable-slash-commands` when skills are not granted.
 * - Windows job & process custody via `spawnRuntime` + `ownedProcess` + `runtimeJobs`.
 * - `cooperativeStop: false` (headless `agy` cannot interrupt mid-step; forced end only).
 * - No direct images (`directImages: false`, refuses image attachments).
 * - `Project Restricted`: refuses attachments AND disables `.agents/mcp_config.json` tool bridge
 *   if any workspace or ancestor `.agents/mcp_config.json` names an MCP server (`restrictedServerFile`).
 * - `cli-checks.ts` `--help` flag verification (zero hardcoded version pins).
 * - Non-DONE step statuses (`agyToolEvent`) + stored outcome recovery (`agyStoredOutcomes`).
 * - Retry/transient attempt error with completed answer (`agyAnsweredDespiteAttempt`).
 * - Pre-truncation secret scrubbing on stderr/errors (`withoutSecrets`).
 */

export const AGY_PERTURN_CONTRACT: CliContract = AGY_CONTRACT;

const MAX_TEXT = 200_000;
const STATUS_MAP: Record<string, 'finished' | 'interrupted' | 'failed'> = {
  SUCCESS: 'finished',
  CANCELED: 'interrupted',
  INTERRUPTED: 'interrupted',
  ERROR: 'failed',
  INVALID: 'failed',
};

export interface AgyPerTurnHelpProbe {
  probeHelp(bin: ResolvedBinary, env: NodeJS.ProcessEnv): Promise<{ readonly version: string; readonly checks: CliChecks }>;
}

export interface AgyPerTurnProcess {
  writeInput(line: string): Promise<void>;
  onEvent(listener: (event: Record<string, unknown>) => void): void;
  onStderrLine(listener: (line: string) => void): void;
  onExit(listener: (info: { readonly code: number | null; readonly error?: Error }) => void): void;
  currentIdentity?(): OwnedProcessIdentity | undefined;
  terminate(): Promise<{ readonly ended: boolean; readonly resourcesReleased: boolean; readonly detail?: string }>;
}

export type AgyPerTurnProcessFactory = (launch: {
  readonly bin: ResolvedBinary;
  readonly cwd: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly generation?: string;
  readonly operationId?: string;
  readonly bridgeDir?: string;
  readonly jobs?: RuntimeJobs;
  readonly providerBroker?: ProviderBrokerOptions;
}) => Promise<AgyPerTurnProcess>;

export type AgyPerTurnExtraInputs = {
  readonly context?: RuntimeSpec['context'];
  readonly images?: readonly string[];
  readonly defaultEffort?: RuntimeSpec['defaultEffort'];
  readonly userSkills?: RuntimeSpec['userSkills'];
  readonly stagedSkills?: readonly string[];
  readonly attachmentImagesLeft?: ReadonlyArray<{ readonly name: string; readonly bytes: number; readonly reason: 'size' | 'count' }>;
  readonly vaultWrite?: { readonly path: string; readonly writer?: unknown };
};
type ExtendedAgyOpenSpec = SessionOpenSpec & AgyPerTurnExtraInputs;
type ExtendedAgyTurnInput = ProviderTurnInput & AgyPerTurnExtraInputs;

/** G5: Where an Antigravity CLI session entry was observed under the store root (read-only, zero sign-in reads). */
export type AgyLeftoverSource = 'summary-db' | 'conversation-db' | 'brain';

export interface AgyStoreSnapshot {
  readonly storeRoot: string;
  readonly summaryIds: ReadonlySet<string>;
  readonly conversationDbIds: ReadonlySet<string>;
  readonly brainIds: ReadonlySet<string>;
  readonly allIds: ReadonlySet<string>;
}

export interface AgyLeftoverCheckResult {
  readonly storeRoot: string;
  readonly expectedIds: readonly string[];
  readonly leftoverIds: readonly string[];
  readonly sources: Readonly<Record<string, readonly AgyLeftoverSource[]>>;
}

const AGY_STORE_ID_RE = /^[A-Za-z0-9-]{8,128}$/;

/**
 * G5: Read-only snapshot of Antigravity CLI session IDs under `storeRoot` (e.g., `~/.gemini/antigravity-cli`
 * or an isolated temp store in tests), reusing v1 `readAntigravityThreads` and `findAntigravityTranscript`
 * plus `<storeRoot>/conversations/*.db`. Never reads credentials and never follows symlinks outside `storeRoot`.
 */
export function snapshotAntigravityStore(storeRoot: string): AgyStoreSnapshot {
  const summaryIds = new Set<string>();
  const conversationDbIds = new Set<string>();
  const brainIds = new Set<string>();
  const allIds = new Set<string>();

  let canonicalRoot: string;
  try {
    canonicalRoot = fs.realpathSync.native(storeRoot);
    if (!fs.statSync(canonicalRoot).isDirectory()) {
      return { storeRoot, summaryIds, conversationDbIds, brainIds, allIds };
    }
  } catch {
    return { storeRoot, summaryIds, conversationDbIds, brainIds, allIds };
  }

  // 1. Read-only `conversation_summaries.db` via v1 `antigravity-index.ts`.
  try {
    clearAntigravityCache();
    for (const thread of readAntigravityThreads(canonicalRoot)) {
      if (thread.id) {
        const norm = thread.id.toLowerCase();
        summaryIds.add(norm);
        allIds.add(norm);
      }
    }
  } catch { /* missing or unreadable summary db */ }

  // 2. Read-only `<storeRoot>/conversations/<id>.db` files (matching v1 `antigravity.ts:494`).
  try {
    const convDir = path.join(canonicalRoot, 'conversations');
    const convStat = fs.lstatSync(convDir, { throwIfNoEntry: false });
    if (convStat && convStat.isDirectory() && !convStat.isSymbolicLink()) {
      const realConvDir = fs.realpathSync.native(convDir);
      if (isInside(canonicalRoot, realConvDir)) {
        for (const entry of fs.readdirSync(realConvDir, { withFileTypes: true })) {
          if (!entry.name.endsWith('.db') || entry.isSymbolicLink()) continue;
          const id = entry.name.slice(0, -3);
          if (!AGY_STORE_ID_RE.test(id)) continue;
          const full = path.join(realConvDir, entry.name);
          try {
            const realFile = fs.realpathSync.native(full);
            if (!isInside(canonicalRoot, realFile) || !fs.statSync(realFile).isFile()) continue;
          } catch { continue; }
          const norm = id.toLowerCase();
          conversationDbIds.add(norm);
          allIds.add(norm);
        }
      }
    }
  } catch { /* missing or unreadable conversations dir */ }

  // 3. Read-only `<storeRoot>/brain/<id>` transcripts via v1 `findAntigravityTranscript` + dir check.
  try {
    const brainDir = path.join(canonicalRoot, 'brain');
    const brainStat = fs.lstatSync(brainDir, { throwIfNoEntry: false });
    if (brainStat && brainStat.isDirectory() && !brainStat.isSymbolicLink()) {
      const realBrainDir = fs.realpathSync.native(brainDir);
      if (isInside(canonicalRoot, realBrainDir)) {
        for (const entry of fs.readdirSync(realBrainDir, { withFileTypes: true })) {
          if (entry.isSymbolicLink() || !entry.isDirectory() || !AGY_STORE_ID_RE.test(entry.name)) continue;
          const full = path.join(realBrainDir, entry.name);
          try {
            const realSub = fs.realpathSync.native(full);
            if (!isInside(canonicalRoot, realSub)) continue;
          } catch { continue; }
          const hasTranscript = Boolean(findAntigravityTranscript(canonicalRoot, entry.name));
          if (hasTranscript || fs.readdirSync(full).length > 0) {
            const norm = entry.name.toLowerCase();
            brainIds.add(norm);
            allIds.add(norm);
          }
        }
      }
    }
  } catch { /* missing or unreadable brain dir */ }

  return { storeRoot: canonicalRoot, summaryIds, conversationDbIds, brainIds, allIds };
}

/** G5: Computes unexpected/ghost Antigravity sessions created between `before` and `after` not present in `allowedIds`. */
export function detectAntigravityLeftoverSessions(
  before: AgyStoreSnapshot,
  after: AgyStoreSnapshot,
  allowedIds: readonly string[] = [],
): AgyLeftoverCheckResult {
  const allowed = new Set(allowedIds.filter(Boolean).map((id) => id.toLowerCase()));
  const leftoverIds: string[] = [];
  const sources: Record<string, AgyLeftoverSource[]> = {};
  for (const id of [...after.allIds].sort()) {
    if (before.allIds.has(id) || allowed.has(id)) continue;
    const foundIn: AgyLeftoverSource[] = [];
    if (after.summaryIds.has(id)) foundIn.push('summary-db');
    if (after.conversationDbIds.has(id)) foundIn.push('conversation-db');
    if (after.brainIds.has(id)) foundIn.push('brain');
    leftoverIds.push(id);
    sources[id] = foundIn;
  }
  return {
    storeRoot: after.storeRoot,
    expectedIds: [...allowed].sort(),
    leftoverIds,
    sources,
  };
}

export interface AntigravityPerTurnDriverOptions {
  readonly bin?: ResolvedBinary;
  readonly resolveBin?: () => Promise<ResolvedBinary | undefined>;
  readonly paths?: AntigravityPaths;
  readonly env?: NodeJS.ProcessEnv;
  readonly helpProbe?: AgyPerTurnHelpProbe;
  readonly processFactory?: AgyPerTurnProcessFactory;
  readonly toolBridgeFactory?: (spec: SessionOpenSpec) => AcpToolBridgeConfig | undefined;
  readonly resolveVaultWrite?: (spec: SessionOpenSpec) => { readonly path: string; readonly writer?: unknown } | undefined;
  /** Skip checking the real `~/.gemini/antigravity-cli/settings.json` in isolated stand-in tests when paths are custom or ruleCheck is provided. */
  readonly verifyRestrictedRules?: (paths: AntigravityPaths) => { readonly ok: boolean; readonly reason?: string };
  /** G5: Injectable Antigravity CLI store path for read-only leftover/ghost session detection (never touches real home in isolated tests). */
  readonly storeRoot?: string;
  /** G5: Callback notified whenever unexpected/ghost sessions appear under `storeRoot` during a turn or pre-input failure. */
  readonly onLeftoverSessions?: (result: AgyLeftoverCheckResult) => void;
  /** G5: When true, settles a turn with leftover/ghost sessions as failed instead of warning only. */
  readonly failOnLeftoverSessions?: boolean;
  /** Opt-in Rust Win32 broker options (`LATTICE_NATIVE_PROVIDER_BROKER`, OFF by default in both v1 and v2). */
  readonly providerBroker?: ProviderBrokerOptions;
}

export const ANTIGRAVITY_PERTURN_CAPABILITIES: ProviderCapabilities = {
  streaming: true,
  cooperativeStop: false,
  interactiveApprovals: false,
  interactiveQuestions: false,
  hostTools: true,
  mcpGating: true,
  mcpReadOnly: false,
  attachments: true,
  directImages: false,
  toolPictures: false,
  nativeTitleSync: false,
  ephemeralHelperMode: false,
  backgroundTasks: false,
  subagents: false,
  fork: false,
  rewind: false,
  compact: false,
  confinementModes: ['project-restricted', 'standard-local', 'trusted'],
};

/** Builds the `cli-checks.ts` `CliChecks` object from raw `--help` output (helpful for stand-ins and live runs). */
export function buildAgyHelpChecks(version: string, helpStdout: string): CliChecks {
  const parsed = parseHelp(helpStdout);
  const pages = [{ name: '', read: true, parsed }];
  const all = declared(AGY_PERTURN_CONTRACT);
  const missing = missingFrom({ pages }, all);
  const unread = uncheckedFor({ pages }, all);
  const unvalued = unvaluedFrom({ pages }, all);
  return {
    version,
    checkedAt: new Date().toISOString(),
    pages,
    result: missing.length ? 'missing' : unread.length || unvalued.length ? 'unchecked' : 'passed',
    missing,
    unread,
    unvalued,
  };
}

/** Builds deterministic headless per-turn `agy` CLI args matching v1 `server/agents/managed/antigravity.ts`. */
export function buildAgyPerTurnArgs(opts: {
  readonly confinement: SessionOpenSpec['confinement'];
  readonly config?: ManagedConfig;
  readonly nativeId?: string;
  readonly settingsPath?: string;
  readonly disableSlashCommands?: boolean;
  readonly addDirs?: readonly string[];
  readonly bridgeDir?: string;
}): string[] {
  const standard = opts.confinement === 'standard-local' || opts.confinement === 'trusted';
  const trusted = opts.confinement === 'trusted' || (opts.config ? runsTrusted('antigravity', opts.config) : false);
  const write = opts.confinement === 'trusted'
    ? true
    : opts.config
      ? editingTools('antigravity', opts.config)
      : false;

  const args: string[] = [
    '--output-format=stream-json',
    '--input-format=stream-json',
    '--print-timeout=0s',
    ...(standard ? [] : ['--sandbox']),
    `--mode=${write ? 'accept-edits' : 'plan'}`,
    ...(trusted ? ['--dangerously-skip-permissions'] : []),
    ...(opts.settingsPath ? [`--settings=${opts.settingsPath}`] : []),
    ...(standard && opts.disableSlashCommands ? ['--disable-slash-commands'] : []),
  ];
  for (const dir of opts.addDirs ?? []) {
    args.push(`--add-dir=${dir}`);
  }
  if (opts.bridgeDir) {
    args.push(`--add-dir=${opts.bridgeDir}`);
  }
  if (opts.config?.model && opts.config.model !== 'default') {
    args.push(`--model=${opts.config.model}`);
  }
  if (opts.config?.effort) {
    args.push(`--effort=${opts.config.effort}`);
  }
  if (opts.nativeId) {
    args.push(`--conversation=${opts.nativeId}`);
  }
  return args;
}

const sameFolder = (a: unknown, b: string): boolean =>
  typeof a === 'string' && a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase();

export async function createStdioAgyProcess(launch: {
  readonly bin: ResolvedBinary;
  readonly cwd: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly generation?: string;
  readonly operationId?: string;
  readonly jobs?: RuntimeJobs;
  readonly providerBroker?: ProviderBrokerOptions;
}): Promise<AgyPerTurnProcess> {
  const sp = spawnArgs(launch.bin, [...launch.args]);
  const generation = launch.generation ?? randomUUID();
  const actionId = launch.operationId ?? generation;
  const jobs = launch.jobs ?? resolveProviderRuntimeJobs(launch.providerBroker);
  const executable = (() => { try { return fs.realpathSync.native(sp.file); } catch { return sp.file; } })();
  assertProcessScopeOpen();
  const child: ChildProcessWithoutNullStreams = spawnRuntime(
    'antigravity',
    sp,
    { cwd: launch.cwd, env: launch.env },
    { key: generation, executable },
    jobs,
  );
  const owned = ownedProcess(
    child,
    undefined,
    actionId,
    !sp.shell ? { jobs, key: generation, executable } : undefined,
  );
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');

  const eventListeners = new Set<(e: Record<string, unknown>) => void>();
  const stderrListeners = new Set<(l: string) => void>();
  const exitListeners = new Set<(info: { readonly code: number | null; readonly error?: Error }) => void>();
  let outBuf = '';
  let errBuf = '';
  let exited = false;
  let exitCode: number | null = null;
  let spawnError: Error | undefined;

  const notifyExit = (info: { readonly code: number | null; readonly error?: Error }) => {
    if (exited) return;
    exited = true;
    for (const listener of exitListeners) listener(info);
  };

  child.stdout.on('data', (chunk: string) => {
    outBuf += chunk;
    for (let idx = outBuf.indexOf('\n'); idx >= 0; idx = outBuf.indexOf('\n')) {
      const line = outBuf.slice(0, idx).trim();
      outBuf = outBuf.slice(idx + 1);
      if (!line) continue;
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        for (const listener of eventListeners) listener(parsed);
      } catch {
        for (const listener of stderrListeners) listener('agy wrote a line that is not JSON.');
      }
    }
  });

  child.stderr.on('data', (chunk: string) => {
    errBuf += chunk;
    for (let idx = errBuf.indexOf('\n'); idx >= 0; idx = errBuf.indexOf('\n')) {
      const line = errBuf.slice(0, idx).trim();
      errBuf = errBuf.slice(idx + 1);
      if (line) for (const listener of stderrListeners) listener(line);
    }
  });

  child.once('error', (error) => {
    spawnError = error;
    notifyExit({ code: null, error });
  });
  child.once('exit', (code) => { exitCode = code; });
  void owned.exited.then(() => notifyExit({ code: exitCode, ...(spawnError ? { error: spawnError } : {}) }));

  const unsubBrokerCrash = isProviderBrokerJobs(jobs)
    ? jobs.subscribeBrokerCrash(generation, (reason) => {
        notifyExit({ code: null, error: Object.assign(new Error(reason), { code: 'BROKER_EXITED' }) });
      })
    : undefined;

  try {
    await owned.own();
    void owned.identify(() => undefined).catch(() => undefined);
  } catch (err) {
    unsubBrokerCrash?.();
    await owned.end().catch(() => undefined);
    throw err;
  }

  void owned.exited.finally(() => { unsubBrokerCrash?.(); });

  return {
    async writeInput(line: string) {
      await new Promise<void>((resolve, reject) => {
        child.stdin.write(line, 'utf8', (err) => {
          if (err) reject(err);
          else {
            child.stdin.end();
            resolve();
          }
        });
      });
    },
    onEvent(listener) { eventListeners.add(listener); },
    onStderrLine(listener) { stderrListeners.add(listener); },
    onExit(listener) { exitListeners.add(listener); },
    currentIdentity: () => (exited ? undefined : owned.currentIdentity()),
    async terminate() {
      const brokerBacked = isProviderBrokerJobs(jobs) && jobs.isRustOwned(generation);
      if (exited && !brokerBacked) {
        unsubBrokerCrash?.();
        return { ended: true, resourcesReleased: true };
      }
      if (brokerBacked) jobs.force(generation);
      let endError: unknown;
      try {
        await owned.end();
      } catch (err) {
        endError = err;
      }
      const liveSurvivors = owned.tree()?.atExit?.live ?? 0;
      if (endError || liveSurvivors > 0) {
        const detail = endError instanceof Error
          ? endError.message
          : `Gemini job still has ${liveSurvivors} live descendant process(es). Cleanup remains unconfirmed.`;
        return { ended: false, resourcesReleased: false, detail };
      }
      unsubBrokerCrash?.();
      const ended = await Promise.race([
        owned.exited.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(exited), 5_000)),
      ]);
      return { ended, resourcesReleased: ended };
    },
  };
}

const defaultHelpProbe: AgyPerTurnHelpProbe = {
  async probeHelp(bin, env) {
    const sp = spawnArgs(bin, ['--version']);
    const versionStdout = await new Promise<string>((resolve, reject) => {
      const child = spawn(sp.file, sp.argv, { env, shell: sp.shell, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (c: string) => { out += c; });
      child.once('error', reject);
      child.once('close', () => resolve(out));
    });
    const version = requireVersion('agy', agyVersion(versionStdout), versionStdout);
    const checks = await probeChecks(`agy:${bin.path}:${version}`, bin, env, AGY_PERTURN_CONTRACT, version, 15_000);
    return { version, checks };
  },
};

export class AntigravityPerTurnDriver implements ProviderDriver {
  readonly id = 'antigravity' as const;
  readonly lifecycle = 'per-turn' as const;
  readonly capabilities: ProviderCapabilities = ANTIGRAVITY_PERTURN_CAPABILITIES;

  private readonly bin: ResolvedBinary;
  private readonly resolveBin?: AntigravityPerTurnDriverOptions['resolveBin'];
  private readonly paths: AntigravityPaths;
  private readonly env: NodeJS.ProcessEnv;
  private readonly helpProbe: AgyPerTurnHelpProbe;
  private readonly processFactory: AgyPerTurnProcessFactory;
  private readonly toolBridgeFactory?: (spec: SessionOpenSpec) => AcpToolBridgeConfig | undefined;
  private readonly resolveVaultWrite?: (spec: SessionOpenSpec) => { readonly path: string; readonly writer?: unknown } | undefined;
  private readonly verifyRestrictedRules: (paths: AntigravityPaths) => { readonly ok: boolean; readonly reason?: string };
  private readonly effectiveStoreRoot?: string;
  private readonly onLeftoverSessions?: (result: AgyLeftoverCheckResult) => void;
  private readonly failOnLeftoverSessions: boolean;
  private readonly providerBroker?: ProviderBrokerOptions;

  constructor(options: AntigravityPerTurnDriverOptions = {}) {
    // LIVE-ASSUMPTION (LIVE-CHECK-3-AGY-ACP): bare `agy` command resolution when no resolved binary is supplied.
    // Fail closed (2026-12-10): no bare `agy` from PATH when no binary was resolved.
    this.resolveBin = options.resolveBin;
    this.bin = options.bin ?? missingBinary('agy', 'Antigravity', 'antigravityBinary');
    this.paths = options.paths ?? antigravityPaths();
    this.env = options.env ?? runtimeEnvironment(process.env);
    this.helpProbe = options.helpProbe ?? defaultHelpProbe;
    this.processFactory = options.processFactory ?? createStdioAgyProcess;
    this.toolBridgeFactory = options.toolBridgeFactory;
    this.resolveVaultWrite = options.resolveVaultWrite;
    this.verifyRestrictedRules = options.verifyRestrictedRules ?? ((p) => {
      const r = nebulaRules(p);
      return r.ok ? { ok: true } : { ok: false, reason: rulesReason(r) };
    });
    // G5: Never read the owner's real `~/.gemini/antigravity-cli` during isolated fake-process unit tests
    // unless `storeRoot`, `paths`, or `onLeftoverSessions` was explicitly supplied (or spawning a real stdio process).
    this.effectiveStoreRoot = options.storeRoot
      ?? (options.paths || !options.processFactory || options.onLeftoverSessions
        ? path.dirname(this.paths.settings)
        : undefined);
    this.onLeftoverSessions = options.onLeftoverSessions;
    this.failOnLeftoverSessions = options.failOnLeftoverSessions ?? false;
    this.providerBroker = options.providerBroker;
  }

  /** G5: Read-only comparison of the configured store root against an earlier snapshot. */
  checkLeftoverSessions(before: AgyStoreSnapshot, allowedIds: readonly string[] = []): AgyLeftoverCheckResult {
    const after = snapshotAntigravityStore(before.storeRoot);
    return detectAntigravityLeftoverSessions(before, after, allowedIds);
  }

  async openSession(spec: SessionOpenSpec): Promise<ProviderSession> {
    if (spec.provider !== 'antigravity') {
      throw Object.assign(new Error(`AntigravityPerTurnDriver cannot open provider '${spec.provider}'.`), { code: 'UNSUPPORTED_BACKEND' });
    }
    const isRestricted = spec.confinement === 'project-restricted';
    const trusted = spec.confinement === 'trusted';

    // Narrow capabilities honestly for Project Restricted (attachments disabled).
    const sessionCaps = isRestricted
      ? narrowCapabilities(this.capabilities, { attachments: false, confinementModes: ['project-restricted'] })
      : narrowCapabilities(this.capabilities, { confinementModes: [spec.confinement] });

    if (isRestricted) {
      const rules = this.verifyRestrictedRules(this.paths);
      if (!rules.ok) {
        throw Object.assign(new Error(rules.reason ?? 'Antigravity Project Restricted deny rules are missing. Nothing was sent.'), { code: 'FORBIDDEN' });
      }
      const hooks = projectHooks(spec.cwd);
      if (hooks) {
        throw Object.assign(
          new Error(`Antigravity cannot run in Project Restricted here: ${hooks} can run commands outside its rules. Nothing was sent.`),
          { code: 'FORBIDDEN' },
        );
      }
    }

    let boundNativeId = spec.nativeId;
    interface ActiveTurn {
      readonly id: string;
      process?: AgyPerTurnProcess;
      stop?: () => Promise<CancelTurnResult>;
      earlyStop?: Promise<CancelTurnResult>;
      reply?: (result: CancelTurnResult | Promise<CancelTurnResult>) => void;
    }
    let active: ActiveTurn | undefined;
    let closed = false;
    const stop = (turn: ActiveTurn) => {
      if (turn.stop) return turn.stop();
      // Probe and spawn both yield. Latch Stop immediately, but wait for no launch or a verified exit.
      return turn.earlyStop ??= new Promise<CancelTurnResult>(resolve => { turn.reply = resolve; });
    };
    const withTurn = (run: (input: ProviderTurnInput, sink: ProviderTurnSink, turn: ActiveTurn) => Promise<ProviderTurnResult>) =>
      async (input: ProviderTurnInput, sink: ProviderTurnSink): Promise<ProviderTurnResult> => {
        if (closed) throw Object.assign(new Error(`Session '${spec.sessionId}' is closed.`), { code: 'SESSION_CLOSED' });
        if (active) throw Object.assign(new Error('Gemini already has an active turn.'), { code: 'CONFLICT' });
        const turn: ActiveTurn = { id: input.operationId };
        active = turn;
        try { return await run(input, sink, turn); }
        finally {
          turn.reply?.({ cancelled: false, cooperative: false, executionEnded: false, resourcesReleased: false });
          if (active === turn && !turn.process) active = undefined;
        }
      };

    const session: ProviderSession = {
      sessionId: spec.sessionId,
      provider: 'antigravity',
      lifecycle: 'per-turn',
      visibility: spec.visibility,
      ...(spec.accountIdentity ? { accountIdentity: spec.accountIdentity } : {}),
      get nativeId() { return boundNativeId; },
      capabilities: sessionCaps,

      dispatchTurn: withTurn(async (input, sink, turn) => {
        const extSpec = spec as ExtendedAgyOpenSpec;
        const extInput = input as ExtendedAgyTurnInput;
        // D1: Turn-scoped `images` come strictly from turn input — never fall back to `spec.images` (Turn 1).
        const directImages = extInput.images;
        // Requirement #2 + v1 `antigravity.ts:404`: no direct images in headless `agy`.
        if (directImages?.length || input.attachmentImages?.length || (input.metadata?.directImages as unknown[] | undefined)?.length) {
          throw Object.assign(
            new Error('Antigravity headless per-turn mode does not accept direct images. Nothing was sent.'),
            { code: 'UNSUPPORTED' },
          );
        }
        // Requirement #2: Project Restricted refuses attachments.
        if (isRestricted && (input.attachmentPaths?.length || spec.attachmentRoots?.length)) {
          throw Object.assign(
            new Error('Antigravity Project Restricted refuses attachments (workspace folder only). Nothing was sent.'),
            { code: 'PROJECT_RESTRICTED_ATTACHMENTS_FORBIDDEN' },
          );
        }
        // D1: Turn-scoped `context` comes strictly from turn input — never resend Turn 1's context pack.
        const effectiveContext = extInput.context;
        const combinedText = [effectiveContext?.text, input.text].filter(Boolean).join('\n\n');
        if (combinedText.length > MAX_TEXT) {
          throw Object.assign(new Error('The message is too long for Antigravity. Nothing was sent.'), { code: 'TOO_LARGE' });
        }

        const standard = !isRestricted;
        const write = trusted
          ? true
          : spec.config
            ? editingTools('antigravity', spec.config)
            : false;
        const protectedFolders = trusted ? [] : nestedProtectedRoots(spec.cwd, spec.protectedRoots ? [...spec.protectedRoots] : undefined);
        const vaultWrite = standard ? (extInput.vaultWrite ?? this.resolveVaultWrite?.(spec) ?? extSpec.vaultWrite) : undefined;
        const addDirs: string[] = [];
        if (standard) {
          for (const d of [
            ...(spec.config?.locations ?? []).map((l) => l.path),
            ...(spec.allowedRoots ?? []),
            ...(spec.attachmentRoots ?? []),
            ...(vaultWrite ? [vaultWrite.path] : []),
          ]) {
            if (!addDirs.some((x) => x.toLowerCase() === d.toLowerCase())) addDirs.push(d);
          }
        }
        const readOnlyDirs = standard
          ? [...(spec.config?.locations ?? []).filter((l) => !l.write || !write).map((l) => l.path), ...(trusted ? [] : spec.attachmentRoots ?? [])]
          : [];

        // `cli-checks.ts` `--help` verification before preparing bridge/launching (G1: zero hardcoded version pins).
        // Pin one answer for both the help check and the process it authorizes.
        const bin = this.resolveBin ? await this.resolveBin() ?? missingBinary('agy', 'Antigravity', 'antigravityBinary') : this.bin;
        const { checks } = await this.helpProbe.probeHelp(bin, this.env);
        if (turn.earlyStop) {
          turn.reply?.({ cancelled: true, cooperative: false, executionEnded: true, resourcesReleased: true, detail: 'Gemini stopped before launch.' });
          return { operationId: input.operationId, state: 'interrupted', executionEnded: true, resourceState: 'resources_released' };
        }

        // Reuse v1 `antigravity.ts` session rules (`nebulaSessionSettings` / `nebulaRestrictedSettings`) and bridge guards.
        // Managed sessions supply the bridge on the open spec. An explicit factory can
        // still decline it. Never allow a server name when there is no folder to stage it in.
        const supplied = this.toolBridgeFactory ? this.toolBridgeFactory(spec) : spec.toolBridge;
        let bridge = supplied?.folder ? { ...supplied, env: supplied.env ?? {} } : undefined;
        let bridgeDisabledReason: string | undefined;
        let sessionSettings: SessionSettings | undefined;
        let settingsPath: string | undefined;
        const bridgePath = bridge?.folder ? path.join(bridge.folder, `bridge-${bridgeKey(spec.sessionId)}`) : undefined;
        const knownMcp = agyServers(
          this.paths.customization ? path.join(this.paths.customization, 'mcp_config.json') : agyMcpFile(),
        ).map((s) => s.name);

        if (standard) {
          const nearby = bridge ? workspaceServers([spec.cwd, ...addDirs]) : [];
          if (bridge && [...knownMcp, ...nearby].includes(bridge.name)) {
            bridgeDisabledReason = `One of your MCP servers is named ${bridge.name}; tool bridge disabled.`;
            bridge = undefined;
          }
          const named = spec.config?.mcp ?? [];
          const reading = (spec.config?.mcpRead ?? []).filter((n) => (spec.mcpReadTools?.[n]?.length ?? 0) > 0);
          try {
            sessionSettings = nebulaSessionSettings(this.paths, {
              grants: spec.config?.grants ?? [],
              mcp: [...named, ...(bridge ? [bridge.name] : [])],
              ...(spec.config?.mcpRead?.length
                ? { mcpRead: Object.fromEntries(spec.config.mcpRead.map((n) => [n, [...(spec.mcpReadTools?.[n] ?? [])]])) }
                : {}),
              knownServers: bridge && !named.length && !reading.length ? [...new Set([...knownMcp, ...nearby])] : knownMcp,
              readOnly: [...readOnlyDirs, ...protectedFolders],
            });
            settingsPath = settingsFile(sessionSettings.settings);
          } catch (err) {
            if ((err as { code?: string }).code === 'FORBIDDEN') {
              throw Object.assign(new Error(`${(err as Error).message} Nothing was sent.`), { code: 'FORBIDDEN' });
            }
            throw Object.assign(new Error(`Antigravity session settings could not be prepared: ${(err as Error).message} Nothing was sent.`), { code: 'UNAVAILABLE' });
          }
        } else {
          if (bridge) {
            const ancestorMcp = restrictedServerFile(spec.cwd);
            if (helpLists(checks, '', '--settings') === false) {
              bridgeDisabledReason = 'This agy help does not list --settings, which Project Restricted tool bridge rules require; tool bridge disabled.';
              bridge = undefined;
            } else if (knownMcp.includes(bridge.name)) {
              bridgeDisabledReason = `One of your MCP servers is named ${bridge.name}; tool bridge disabled.`;
              bridge = undefined;
            } else if (ancestorMcp) {
              bridgeDisabledReason = `${ancestorMcp} names an MCP server, which Project Restricted keeps denied with mcp(*); tool bridge disabled.`;
              bridge = undefined;
            } else {
              sessionSettings = nebulaRestrictedSettings(this.paths, {
                bridge: bridge.name,
                knownServers: knownMcp,
                readOnly: [...(bridgePath ? [bridgePath] : []), path.join(spec.cwd, '.agents')],
                protectedFolders,
              });
              settingsPath = settingsFile(sessionSettings.settings);
            }
          }
          if (!bridge && protectedFolders.length) {
            sessionSettings = nebulaRestrictedSettings(this.paths, { protectedFolders });
            settingsPath = settingsFile(sessionSettings.settings);
          }
        }

        const disableSlashCommands = standard && !(sessionSettings?.slash ?? false);
        const preflightArgs = buildAgyPerTurnArgs({
          confinement: spec.confinement,
          config: spec.config,
          nativeId: boundNativeId,
          settingsPath,
          disableSlashCommands,
          addDirs,
          bridgeDir: bridge ? 'lattice-bridge-placeholder' : undefined,
        });

        const turnCheck = checkCommandLine('agy', checks, preflightArgs, AGY_PERTURN_CONTRACT, trusted);
        if (turnCheck.notices.length) {
          sink.emit({ kind: 'diagnostic', level: 'warn', text: `agy --help did not list optional flag(s): ${turnCheck.notices.join(', ')}.` });
        }

        // Write per-turn bridge folder only after preflight checks pass; clean up on exit.
        let bridgeDir: string | undefined;
        const turnGen = randomUUID();
        const secrets = bridge
          ? acpSecretValues({ toolBridge: { name: bridge.name, command: bridge.command, args: [...bridge.args], env: { ...bridge.env }, folder: bridge.folder ?? '' }, mcpServers: {} })
          : [];
        const hide = (text: string) => withoutSecrets(text, secrets);

        if (bridge && bridge.folder) {
          bridgeDir = writeBridgeFolder(
            { name: bridge.name, command: bridge.command, args: [...bridge.args], env: { ...bridge.env }, folder: bridge.folder },
            bridgeKey(spec.sessionId),
            turnGen,
          );
        }

        const args = buildAgyPerTurnArgs({
          confinement: spec.confinement,
          config: spec.config,
          nativeId: boundNativeId,
          settingsPath,
          disableSlashCommands,
          addDirs,
          bridgeDir,
        });

        const cleanupBridge = () => {
          if (bridgeDir) {
            try { removeBridgeFolder(bridgeDir, turnGen); } catch { /* ignore */ }
            bridgeDir = undefined;
          }
        };

        const priorNativeId = boundNativeId;
        const storeBefore = this.effectiveStoreRoot ? snapshotAntigravityStore(this.effectiveStoreRoot) : undefined;
        let leftoverChecked = false;
        const runLeftoverCheck = (allowCurrentConversation: boolean): AgyLeftoverCheckResult | undefined => {
          if (!storeBefore || leftoverChecked) return undefined;
          leftoverChecked = true;
          const isEphemeral = (input.visibility ?? spec.visibility) === 'ephemeral-helper';
          const allowedIds: string[] = [];
          if (priorNativeId) allowedIds.push(priorNativeId);
          if (allowCurrentConversation && !isEphemeral && convRef.id) allowedIds.push(convRef.id);
          const check = this.checkLeftoverSessions(storeBefore, allowedIds);
          if (check.leftoverIds.length > 0) {
            const detail = check.leftoverIds
              .map((id) => `${id} (${(check.sources[id] ?? []).join('+')})`)
              .join(', ');
            sink.emit({
              kind: 'diagnostic',
              level: 'warn',
              text: `antigravity_leftover_sessions: detected ${check.leftoverIds.length} unexpected session(s) in ${check.storeRoot}: ${detail}`,
            });
            try { this.onLeftoverSessions?.(check); } catch { /* observation callback never crashes settlement */ }
          }
          return check;
        };

        let proc: AgyPerTurnProcess;
        try {
          proc = await this.processFactory({
            bin,
            cwd: spec.cwd,
            args,
            env: this.env,
            generation: turnGen,
            operationId: input.operationId,
            bridgeDir,
            ...(this.providerBroker ? { providerBroker: this.providerBroker } : {}),
          });
        } catch (err) {
          runLeftoverCheck(false);
          cleanupBridge();
          throw err;
        }

        turn.process = proc;
        let submitted = false;
        let acknowledged = false;
        let answered = false;
        let textOut = '';
        const convRef: { id?: string } = {};
        const openSteps = new Map<number, string>();

        let resolveInit!: (e: Record<string, unknown>) => void;
        let rejectInit!: (e: Error) => void;
        const initPromise = new Promise<Record<string, unknown>>((resolve, reject) => {
          resolveInit = resolve;
          rejectInit = reject;
        });

        let resolveTurn!: (r: ProviderTurnResult) => void;
        const turnPromise = new Promise<ProviderTurnResult>((resolve) => { resolveTurn = resolve; });
        let settled = false;
        const finish = (r: ProviderTurnResult) => {
          if (settled) return;
          settled = true;
          turn.process = undefined;
          if (active === turn) active = undefined;
          const leftover = runLeftoverCheck(submitted);
          cleanupBridge();
          if (this.failOnLeftoverSessions && leftover && leftover.leftoverIds.length > 0 && r.state === 'finished') {
            resolveTurn({
              ...r,
              state: 'failed',
              error: `Antigravity left ${leftover.leftoverIds.length} unexpected session(s) in ${leftover.storeRoot}: ${leftover.leftoverIds.join(', ')}`,
            });
            return;
          }
          resolveTurn(r);
        };

        // The owned process can exit inside terminate(), before the job's release receipt arrives.
        // Join concurrent Stops for this operation. A provider result that won the race stays final.
        let stopping: Promise<CancelTurnResult> | undefined;
        turn.stop = () => stopping ??= Promise.resolve().then(async (): Promise<CancelTurnResult> => {
          if (settled) return { cancelled: false, cooperative: false, executionEnded: false, resourcesReleased: false };
          const res = await proc.terminate();
          const released = res.ended && res.resourcesReleased;
          if (released) {
            finish({ operationId: input.operationId, state: 'interrupted', executionEnded: true, resourceState: 'resources_released' });
            rejectInit(new Error('Gemini stopped before input.'));
          }
          return {
            cancelled: res.ended, cooperative: false, executionEnded: res.ended, resourcesReleased: released,
            detail: released ? 'Gemini stopped.' : hide(res.detail ?? 'Gemini cleanup could not be confirmed.'),
          };
        }).finally(() => { if (!settled) stopping = undefined; });

        const pendingStop = () => stopping;

        const endOpenSteps = () => {
          if (!openSteps.size || !convRef.id || !/^[A-Za-z0-9-]{8,80}$/.test(convRef.id)) return;
          const root = path.dirname(this.paths.settings);
          const found = agyStoredOutcomes(path.join(root, 'conversations', `${convRef.id}.db`), root, [...openSteps.keys()]);
          for (const [idx, end] of found) {
            const tool = openSteps.get(idx)!;
            openSteps.delete(idx);
            sink.emit({
              kind: 'tool',
              phase: 'result',
              callId: `step-${idx}`,
              tool,
              success: 'done' in end,
              ...('failed' in end && end.reason ? { text: hide(end.reason) } : {}),
            });
          }
        };

        proc.onStderrLine((line) => {
          sink.emit({ kind: 'diagnostic', level: 'warn', text: hide(line).slice(0, 300) });
        });

        proc.onEvent((e) => {
          if (e.event === 'init') {
            resolveInit(e);
            return;
          }
          if (!submitted) return;
          if (e.event === 'step_update') {
            const s = (e.step_update ?? e) as Record<string, unknown>;
            const turnId = `${convRef.id ?? spec.sessionId}:${input.operationId}`;
            if (!acknowledged) {
              acknowledged = true;
              sink.acknowledged?.(turnId);
            }
            if (typeof s.text_delta === 'string' && s.text_delta) {
              textOut += s.text_delta;
              sink.emit({ kind: 'text', text: s.text_delta, delta: true, ...(s.step_index !== undefined ? { itemId: `step-${String(s.step_index)}` } : {}) });
            } else {
              const ev = agyToolEvent(s, turnId);
              if (ev) {
                const detail = (ev.detail ?? {}) as Record<string, unknown>;
                const phase = detail.phase === 'started' ? 'call' : 'result';
                const idx = Number(s.step_index);
                if (Number.isInteger(idx)) {
                  if (phase === 'call') openSteps.set(idx, ev.text);
                  else openSteps.delete(idx);
                }
                sink.emit({
                  kind: 'tool',
                  phase,
                  callId: ev.itemId ?? `step-${String(s.step_index ?? '0')}`,
                  tool: ev.text,
                  ...(phase === 'result' ? { success: detail.phase === 'completed' } : {}),
                });
              }
            }
            if (s.tool_name) answered = false;
            else if (s.state === 'DONE') answered = true;
            return;
          }
          if (e.event === 'result') {
            endOpenSteps();
            const r = (e.result ?? {}) as Record<string, unknown>;
            const mapped = STATUS_MAP[String(r.status)] ?? 'unknown';
            if (typeof r.response === 'string' && !textOut) {
              textOut = r.response;
              sink.emit({ kind: 'text', text: r.response, delta: false });
            }
            if (agyAnsweredDespiteAttempt(r.status, r.error, answered)) {
              sink.emit({ kind: 'diagnostic', level: 'info', text: 'Antigravity reported a transient attempt error after completing its answer; recorded as finished.' });
              finish({
                operationId: input.operationId,
                state: 'finished',
                nativeTurnId: `${convRef.id ?? spec.sessionId}:${input.operationId}`,
                text: textOut,
                executionEnded: true,
                resourceState: 'resources_released',
              });
              return;
            }
            const signal = mapped === 'failed' ? agySignal(r) : undefined;
            const confirmedEnd = mapped !== 'unknown';
            finish({
              operationId: input.operationId,
              state: mapped,
              nativeTurnId: `${convRef.id ?? spec.sessionId}:${input.operationId}`,
              ...(textOut ? { text: textOut } : {}),
              ...(mapped === 'failed' ? { error: hide(String(r.error ?? 'Antigravity reported an error.')).slice(0, 500) } : {}),
              ...(mapped === 'unknown' ? { error: `Antigravity reported unrecognized result status "${String(r.status ?? '')}".` } : {}),
              ...(signal ? { signal } : {}),
              executionEnded: confirmedEnd,
              resourceState: confirmedEnd ? 'resources_released' : 'release_unconfirmed',
            });
          }
        });

        proc.onExit(async ({ code, error }) => {
          if (stopping) await stopping.catch(() => undefined);
          if (settled) return;
          rejectInit(error ?? new Error('Antigravity exited before reporting init settings.'));
          const exitConfirmed = code !== null && !error;
          finish({
            operationId: input.operationId,
            state: submitted ? 'unknown' : 'failed',
            error: hide(error?.message ?? (submitted ? 'Antigravity exited without reporting a result.' : 'Antigravity exited before receiving input. Nothing was sent.')),
            executionEnded: submitted ? false : exitConfirmed,
            resourceState: submitted ? 'release_unconfirmed' : (exitConfirmed ? 'resources_released' : 'release_unconfirmed'),
          });
        });

        turn.reply?.(turn.stop());

        // Wait for `init` event and verify conversation ID, cwd, permission_mode, and re-verify Project Restricted rules before stdin!
        let init: Record<string, unknown>;
        try {
          init = await initPromise;
        } catch (err) {
          if (settled) return turnPromise;
          runLeftoverCheck(false);
          cleanupBridge();
          throw Object.assign(new Error(hide((err as Error).message)), { code: 'UNAVAILABLE' });
        }

        if (stopping || settled) return turnPromise;
        const initInfo = (init.init ?? {}) as Record<string, unknown>;
        const cid = init.conversation_id;
        if (typeof cid !== 'string' || !/^[A-Za-z0-9-]{8,128}$/.test(cid)) {
          await proc.terminate();
          runLeftoverCheck(false);
          cleanupBridge();
          throw Object.assign(new Error('Antigravity did not report a valid conversation identity. Nothing was sent.'), { code: 'UNAVAILABLE' });
        }
        if (boundNativeId && cid !== boundNativeId) {
          await proc.terminate();
          runLeftoverCheck(false);
          cleanupBridge();
          throw Object.assign(new Error('Antigravity opened a different conversation than requested. Nothing was sent.'), { code: 'CONFLICT' });
        }
        convRef.id = cid;
        if (!boundNativeId) {
          boundNativeId = cid;
          sink.identified?.(cid);
        }

        if (initInfo.cwd !== undefined && !sameFolder(initInfo.cwd, spec.cwd)) {
          await proc.terminate();
          runLeftoverCheck(false);
          cleanupBridge();
          throw Object.assign(new Error('Antigravity reported a different working folder. Nothing was sent.'), { code: 'FORBIDDEN' });
        }

        const mode = initInfo.permission_mode;
        if (trusted ? mode !== PROCEED_MODE : !safePermissionMode(mode)) {
          await proc.terminate();
          runLeftoverCheck(false);
          cleanupBridge();
          throw Object.assign(
            new Error(trusted
              ? `Antigravity reported permission mode "${String(mode)}" instead of ${PROCEED_MODE}. Nothing was sent.`
              : `Antigravity reported unsafe permission mode "${String(mode)}". Nothing was sent.`),
            { code: 'FORBIDDEN' },
          );
        }

        // Re-verify Project Restricted deny rules right before writing stdin (G4).
        if (isRestricted) {
          const rulesAgain = this.verifyRestrictedRules(this.paths);
          if (!rulesAgain.ok) {
            await proc.terminate();
            runLeftoverCheck(false);
            cleanupBridge();
            throw Object.assign(new Error(rulesAgain.reason ?? 'Antigravity Project Restricted rules changed before submission. Nothing was sent.'), { code: 'FORBIDDEN' });
          }
        }

        if (bridgeDisabledReason) {
          sink.emit({ kind: 'diagnostic', level: 'warn', text: bridgeDisabledReason });
        }

        submitted = true;
        const payload = `${JSON.stringify({ event: 'user', message: { role: 'user', content: [{ type: 'text', text: combinedText }] } })}\n`;
        try {
          await proc.writeInput(payload);
        } catch (err) {
          await pendingStop()?.catch(() => undefined);
          finish({
            operationId: input.operationId,
            state: 'unknown',
            nativeTurnId: `${convRef.id ?? spec.sessionId}:${input.operationId}`,
            error: hide((err as Error)?.message ?? 'Antigravity write failed after submission began.'),
            executionEnded: false,
            resourceState: 'release_unconfirmed',
          });
          return turnPromise;
        }
        return turnPromise;
      }),

      async cancelTurn(operationId: string, opts?: { readonly cooperative?: boolean; readonly reason?: string }): Promise<CancelTurnResult> {
        // Requirement #2: headless `agy` has `cooperativeStop: false`.
        if (opts?.cooperative === true) {
          return {
            cancelled: false,
            cooperative: false,
            executionEnded: false,
            resourcesReleased: false,
            detail: 'Antigravity per-turn headless mode does not support cooperative mid-step cancel; use forced stop.',
          };
        }
        if (!active || active.id !== operationId) {
          return {
            cancelled: false,
            cooperative: false,
            executionEnded: false,
            resourcesReleased: false,
            detail: `Unknown or inactive Antigravity operation '${operationId}'; process exit unconfirmed (release_unconfirmed).`,
          };
        }
        return stop(active);
      },

      ownedProcesses: (): readonly OwnedProcessIdentity[] => {
        if (closed || !active?.process) return [];
        const id = active.process.currentIdentity?.();
        return id && Number.isInteger(id.pid) && id.pid > 0 && Boolean(id.createdAt) && Boolean(id.executable) ? [id] : [];
      },

      async close(): Promise<void> {
        closed = true;
        if (active) await stop(active).catch(() => undefined);
      },
    };

    return session;
  }
}

export function createAntigravityPerTurnDriver(options: AntigravityPerTurnDriverOptions = {}): AntigravityPerTurnDriver {
  return new AntigravityPerTurnDriver(options);
}
