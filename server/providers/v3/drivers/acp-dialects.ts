import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { editingTools, effectiveApprovals, effectiveNetwork, runsTrusted, type Approvals } from '../../../../shared/access.js';
import type { TurnSignal } from '../../../../shared/limits.js';
import type { ManagedConfig, RuntimeModel } from '../../../../shared/unified.js';
import { isInside } from '../../../lib/paths.js';
import { spawnArgs, type ResolvedBinary } from '../../common.js';
import type { ProtectedPlace } from '../../../agents/managed/path-policy.js';
import {
  acpHandedMcpServers,
  acpMcpListChars,
  acpSecretValues,
  hiddenSignal,
  HERMES_MCP_MAX,
  HERMES_MCP_MAX_CHARS,
  withoutSecrets,
  type AcpMcpServer,
  type AcpPermissionOption,
  type AcpRemoteMcpServer,
  type AcpToolCall,
} from '../../../agents/managed/acp-turn.js';
import { modelListFailure } from '../../../agents/managed/model-list-error.js';
import { AGY_CONTRACT, agyReportedEfforts, agyVersion } from '../../../agents/managed/antigravity.js';
import {
  declared,
  missingFrom,
  parseHelp,
  uncheckedFor,
  unvaluedFrom,
  type CliChecks,
  type CliContract,
} from '../../../agents/managed/cli-checks.js';
import type { RuntimeSpec } from '../../../agents/managed/contract.js';
import type { AsyncVaultNoteWriter } from '../../../agents/managed/local-tools.js';
import type { VaultNoteWriter } from '../../../vault/direct-writes.js';
import { ASKING_MODES, GROK_CONTRACT, grokArgs, grokClosedFiles, grokOpen, grokRoleRefuses, grokVersion, parseGrokModels } from '../../../agents/managed/grok.js';
import { hermesMcpLimitProblem, hermesRoleRefuses } from '../../../agents/managed/hermes.js';
import {
  openCodeManagedEnvironment,
  openCodeManagedProfile,
  openCodeTrustedEnvironment,
  prepareOpenCodePrivateProfile,
  type OpenCodeLocalRoute,
} from '../../../agents/managed/opencode.js';
import { TOOL_BRIDGE_NAME } from '../../../agents/managed/turn-tools.js';
import type { ConfinementMode, LocalSubBackend, ProviderCapabilities, ProviderId, SessionOpenSpec } from '../contract.js';

/**
 * Declarative ACP Dialect Table for Lattice Aspect v3 persistent ACP runtimes:
 * - `antigravity` (`agy acp`, with Phase 0 fallback to `antigravity-perturn-driver.ts`)
 * - `grok` (`grok agent stdio`)
 * - `opencode` (`opencode acp`)
 * - `local` / `hermes` (`hermes acp`)
 *
 * Zero `electron` imports. `accountIdentity?: string` is strictly plain opaque metadata (Req #6).
 */

export type AcpDialectKey = 'antigravity' | 'grok' | 'opencode' | 'local-hermes';

export type GrokSandboxProfile = 'trusted-none' | 'read-only' | 'workspace';

export interface AcpMcpServerDefinition {
  readonly type: 'stdio' | 'http' | 'sse';
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface AcpToolBridgeConfig {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly folder?: string;
  readonly emptyBridge?: boolean;
}

export interface AcpSessionPolicyInput {
  readonly sessionId: string;
  readonly cwd: string;
  readonly confinement: ConfinementMode;
  readonly nativeId?: string;
  readonly config?: ManagedConfig;
  readonly protectedRoots?: readonly string[];
  readonly searchProtected?: ReadonlyArray<ProtectedPlace>;
  readonly allowedRoots?: readonly string[];
  readonly attachmentRoots?: readonly string[];
  readonly hostTools?: readonly string[];
  readonly toolBridge?: AcpToolBridgeConfig;
  readonly emptyBridge?: AcpToolBridgeConfig;
  readonly mcpServers?: Readonly<Record<string, AcpMcpServerDefinition>>;
  readonly vaultRead?: { readonly path: string };
  readonly vaultWrite?: { readonly path: string; readonly writer?: VaultNoteWriter | AsyncVaultNoteWriter };
  readonly home?: string;
}

export interface AcpMcpResolution {
  readonly servers: Array<AcpMcpServer | AcpRemoteMcpServer>;
  readonly ownerNames: readonly string[];
  readonly leftOut: ReadonlyArray<{ readonly name: string; readonly transport: 'http' | 'sse' }>;
  readonly usedEmptyBridge?: boolean;
}

export interface AcpPermissionContext {
  readonly tool: AcpToolCall;
  readonly kind: string;
  readonly options: readonly AcpPermissionOption[];
  readonly codeMode?: boolean;
  readonly detailNote?: string;
}

export interface AsyncProcessOutput {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export type AsyncCommandRunner = (
  file: string,
  argv: readonly string[],
  opts: { readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly shell?: boolean; readonly timeoutMs: number },
) => Promise<AsyncProcessOutput>;

/** Default non-blocking async command runner (replaces legacy synchronous `spawnSync` model listing). */
export const runCommandAsync: AsyncCommandRunner = (file, argv, opts) =>
  new Promise((resolve, reject) => {
    const child = spawn(file, [...argv], {
      cwd: opts.cwd,
      env: opts.env,
      shell: opts.shell ?? false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch { /* exited */ }
      reject(Object.assign(new Error(`Command timed out after ${opts.timeoutMs} ms.`), { code: 'TIMEOUT' }));
    }, opts.timeoutMs);

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => { if (stdout.length < 512_000) stdout += chunk; });
    child.stderr?.on('data', (chunk: string) => { if (stderr.length < 128_000) stderr += chunk; });
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.once('close', (status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });

/**
 * Shared A1 secret scrubbing: ALWAYS runs `withoutSecrets` BEFORE slicing to `maxChars` (default 200),
 * ensuring no partial secret prefix leaks across the truncation boundary.
 */
export function scrubAcpError(raw: string, secrets: readonly string[], maxChars = 200): string {
  const hidden = withoutSecrets(raw, secrets);
  return hidden.length > maxChars ? hidden.slice(0, maxChars) : hidden;
}

/** Shared A1 signal scrubbing: hides secret values in `signal.words` and removes leaking code/reason fields. */
export function scrubAcpSignal(signal: TurnSignal | undefined, secrets: readonly string[]): TurnSignal | undefined {
  return hiddenSignal(signal, (text) => withoutSecrets(text, secrets));
}

/** Collects every secret value from handed MCP servers and tool bridge definitions for pre-truncation scrubbing. */
export function collectAcpSecrets(input: Pick<AcpSessionPolicyInput, 'toolBridge' | 'emptyBridge' | 'mcpServers'>): string[] {
  const mcpRecord: RuntimeSpec['mcpServers'] = {};
  for (const [name, def] of Object.entries(input.mcpServers ?? {})) {
    if (def.type === 'stdio') {
      mcpRecord[name] = { type: 'stdio', command: def.command ?? '', args: [...(def.args ?? [])], env: { ...(def.env ?? {}) } };
    } else {
      mcpRecord[name] = { type: def.type, url: def.url ?? '', headers: { ...(def.headers ?? {}) } };
    }
  }
  const bridge = input.toolBridge
    ? { name: input.toolBridge.name, command: input.toolBridge.command, args: [...input.toolBridge.args], env: { ...input.toolBridge.env }, folder: input.toolBridge.folder ?? '' }
    : undefined;
  const emptyBridge = input.emptyBridge
    ? { name: input.emptyBridge.name, command: input.emptyBridge.command, args: [...input.emptyBridge.args], env: { ...input.emptyBridge.env }, folder: input.emptyBridge.folder ?? '' }
    : undefined;
  const combined = [
    ...acpSecretValues({ toolBridge: bridge, mcpServers: mcpRecord }),
    ...(emptyBridge ? acpSecretValues({ toolBridge: emptyBridge, mcpServers: {} }) : []),
  ];
  return [...new Set(combined)].sort((a, b) => b.length - a.length);
}

// ---------------------------------------------------------------------------
// 1. Antigravity (`agy acp`) dialect helpers
// ---------------------------------------------------------------------------

// LIVE-ASSUMPTION (LIVE-CHECK-3-AGY-ACP): `agy acp` is assumed to speak ACP protocolVersion 1
// over stdio JSON-RPC 2.0 with `initialize`, `session/new`, `session/load`, `session/prompt`,
// `session/cancel`, and interactive `session/request_permission` callbacks. Until Live Check 3
// confirms `Project Restricted` enforcement under `agy acp` without mutating global settings,
// `Project Restricted` and unverified installs deterministically route in Phase 0 to
// `antigravity-perturn-driver.ts`.
export const AGY_ACP_LIVE_ASSUMPTION = 'LIVE-CHECK-3-AGY-ACP';

export interface ProbeCleanupResult {
  readonly deleted: readonly string[];
  readonly skippedOutsideProbeDir: readonly string[];
}

/**
 * Deletes ONLY throwaway probe files inside a dedicated temp probe directory.
 * Never follows symlinks and NEVER touches unrelated conversations or `~/.gemini/antigravity-cli`.
 */
export function cleanupProbeArtifacts(probeDir: string, trackedFiles?: readonly string[]): ProbeCleanupResult {
  const deleted: string[] = [];
  const skippedOutsideProbeDir: string[] = [];
  let canonicalProbeDir: string;
  try {
    canonicalProbeDir = fs.realpathSync.native(probeDir);
  } catch {
    return { deleted, skippedOutsideProbeDir };
  }
  const probeBaseName = path.basename(canonicalProbeDir).toLowerCase();
  if (!probeBaseName.includes('probe') && !probeBaseName.includes('live-check')) {
    throw Object.assign(
      new Error(`Refusing probe cleanup outside a dedicated probe directory ('${probeDir}').`),
      { code: 'UNSAFE_PROBE_CLEANUP_DIR' },
    );
  }

  const targets = trackedFiles
    ? [...trackedFiles]
    : fs.readdirSync(canonicalProbeDir).map((entry) => path.join(canonicalProbeDir, entry));

  for (const candidate of targets) {
    const resolved = path.resolve(canonicalProbeDir, candidate);
    if (!isInside(canonicalProbeDir, resolved) || resolved.toLowerCase() === canonicalProbeDir.toLowerCase()) {
      skippedOutsideProbeDir.push(candidate);
      continue;
    }
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(resolved);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) {
      skippedOutsideProbeDir.push(candidate);
      continue;
    }
    try {
      const realTarget = fs.realpathSync.native(resolved);
      if (!isInside(canonicalProbeDir, realTarget)) {
        skippedOutsideProbeDir.push(candidate);
        continue;
      }
    } catch {
      skippedOutsideProbeDir.push(candidate);
      continue;
    }
    fs.rmSync(resolved, { recursive: true, force: true });
    deleted.push(resolved);
  }
  return { deleted, skippedOutsideProbeDir };
}

/** Async non-blocking `agy models` listing (no `spawnSync`, no version pin, opaque model IDs preserved). */
export async function listAgyModelsAsync(
  bin: ResolvedBinary,
  cwd: string,
  env: NodeJS.ProcessEnv,
  runner: AsyncCommandRunner = runCommandAsync,
): Promise<RuntimeModel[]> {
  const sp = spawnArgs(bin, ['models']);
  const res = await runner(sp.file, sp.argv, { cwd, env, shell: sp.shell, timeoutMs: 30_000 });
  if (res.status !== 0) {
    throw Object.assign(new Error(modelListFailure('antigravity', res)), { code: 'UNAVAILABLE' });
  }
  return res.stdout
    .split(/\r?\n/)
    .map((line) => /^([a-z0-9][a-z0-9._-]{0,80})\t(.{1,120})$/i.exec(line.trim()))
    .filter((m): m is RegExpExecArray => Boolean(m))
    .map((m) => ({ id: m[1]!, label: m[2]!.trim(), efforts: agyReportedEfforts(m[2]!.trim()), images: false }));
}

// ---------------------------------------------------------------------------
// 2. Grok (`grok agent stdio`) dialect helpers
// ---------------------------------------------------------------------------

/** Builds `cli-checks.ts` `CliChecks` from raw `grok --help` and `grok agent --help` outputs using v1 `GROK_CONTRACT`. */
export function buildGrokHelpChecks(version: string, rootHelpStdout: string, agentHelpStdout: string): CliChecks {
  const pages = [
    { name: '', read: true, parsed: parseHelp(rootHelpStdout) },
    { name: 'agent', read: true, parsed: parseHelp(agentHelpStdout) },
  ];
  const all = declared(GROK_CONTRACT);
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

/** Async non-blocking `grok models` listing (replaces legacy synchronous `spawnSync`). */
export async function listGrokModelsAsync(
  bin: ResolvedBinary,
  cwd: string,
  env: NodeJS.ProcessEnv,
  runner: AsyncCommandRunner = runCommandAsync,
): Promise<RuntimeModel[]> {
  const sp = spawnArgs(bin, ['models']);
  const res = await runner(sp.file, sp.argv, { cwd, env, shell: sp.shell, timeoutMs: 30_000 });
  if (res.status !== 0) {
    throw Object.assign(new Error(modelListFailure('grok', res)), { code: 'UNAVAILABLE' });
  }
  return parseGrokModels(res.stdout);
}

/** Computes the Grok sandbox profile for a session config (`trusted-none` vs `read-only` vs `workspace`). */
export function grokSandboxProfileFor(config: ManagedConfig, confinement: ConfinementMode): GrokSandboxProfile {
  if (confinement === 'trusted' || grokOpen(config)) return 'trusted-none';
  return grokRoleRefuses(config) ? 'read-only' : 'workspace';
}

export interface GuardStoreOptions {
  readonly dataDir?: string;
  readonly stateFile?: string;
}

function resolveGuardFile(fileName: string, opts?: GuardStoreOptions): string | undefined {
  if (opts?.stateFile) return opts.stateFile;
  if (opts?.dataDir) return path.join(opts.dataDir, 'v3-guards', fileName);
  return undefined;
}

function readGuardJson<T>(filePath: string | undefined): T | undefined {
  if (!filePath) return undefined;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

function writeGuardJsonAtomic(filePath: string | undefined, value: unknown): void {
  if (!filePath) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, filePath);
}

/**
 * Tracks the sandbox profile each Grok conversation started under and refuses resuming under
 * a different profile (Grok refuses `--sandbox` profile switches on resume; `DECISIONS.md:1970`).
 * Disk-backed under `dataDir` (atomic JSON writes) so process restarts never reset the guard.
 */
export class GrokSandboxProfileGuard {
  private readonly profiles = new Map<string, GrokSandboxProfile>();
  private readonly stateFile?: string;

  constructor(options?: GuardStoreOptions) {
    this.stateFile = resolveGuardFile('grok-sandbox-profiles.json', options);
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    const saved = readGuardJson<{ version?: number; profiles?: Record<string, GrokSandboxProfile> }>(this.stateFile);
    if (saved?.version === 1 && saved.profiles && typeof saved.profiles === 'object') {
      for (const [key, val] of Object.entries(saved.profiles)) {
        if (val === 'trusted-none' || val === 'read-only' || val === 'workspace') {
          this.profiles.set(key, val);
        }
      }
    }
  }

  private persist(): void {
    if (!this.stateFile) return;
    writeGuardJsonAtomic(this.stateFile, {
      version: 1,
      profiles: Object.fromEntries(this.profiles.entries()),
    });
  }

  record(conversationKey: string, profile: GrokSandboxProfile): void {
    if (!this.profiles.has(conversationKey)) {
      this.profiles.set(conversationKey, profile);
      this.persist();
    }
  }

  verifyResume(conversationKey: string, nextProfile: GrokSandboxProfile): void {
    if (!this.profiles.has(conversationKey) && this.stateFile) {
      this.loadFromDisk();
    }
    const initial = this.profiles.get(conversationKey);
    if (!initial) {
      this.profiles.set(conversationKey, nextProfile);
      this.persist();
      return;
    }
    if (initial !== nextProfile) {
      throw Object.assign(
        new Error(`Grok conversation '${conversationKey}' began under sandbox profile '${initial}' and cannot be resumed under '${nextProfile}'. Start a new conversation. Nothing was sent.`),
        { code: 'SANDBOX_PROFILE_MISMATCH', initialProfile: initial, requestedProfile: nextProfile },
      );
    }
  }

  get(conversationKey: string): GrokSandboxProfile | undefined {
    if (!this.profiles.has(conversationKey) && this.stateFile) {
      this.loadFromDisk();
    }
    return this.profiles.get(conversationKey);
  }
}

// ---------------------------------------------------------------------------
// 3. OpenCode (`opencode acp`) dialect helpers
// ---------------------------------------------------------------------------

export interface OpenCodeIsolationCacheEntry {
  readonly binaryKey: string;
  readonly cwd: string;
  readonly verified: boolean;
  readonly checkedAtMs: number;
  readonly detail?: string;
}

/** Per-binary + cwd isolation probe cache for OpenCode (avoids repeating slow probes on multi-turn sessions). */
export class OpenCodeIsolationProbeCache {
  private readonly entries = new Map<string, OpenCodeIsolationCacheEntry>();
  private readonly ttlMs: number;

  constructor(ttlMs = 10 * 60_000) {
    this.ttlMs = Math.max(1_000, ttlMs);
  }

  private key(binaryKey: string, cwd: string): string {
    const norm = process.platform === 'win32' ? cwd.toLowerCase() : cwd;
    return `${binaryKey}::${norm}`;
  }

  get(binaryKey: string, cwd: string, nowMs = Date.now()): OpenCodeIsolationCacheEntry | undefined {
    const entry = this.entries.get(this.key(binaryKey, cwd));
    if (!entry) return undefined;
    if (nowMs - entry.checkedAtMs >= this.ttlMs) {
      this.entries.delete(this.key(binaryKey, cwd));
      return undefined;
    }
    return entry;
  }

  set(binaryKey: string, cwd: string, verified: boolean, detail?: string, nowMs = Date.now()): OpenCodeIsolationCacheEntry {
    const entry: OpenCodeIsolationCacheEntry = { binaryKey, cwd, verified, checkedAtMs: nowMs, ...(detail ? { detail } : {}) };
    this.entries.set(this.key(binaryKey, cwd), entry);
    return entry;
  }

  invalidate(binaryKey?: string): void {
    if (!binaryKey) {
      this.entries.clear();
      return;
    }
    for (const [k, v] of this.entries) {
      if (v.binaryKey === binaryKey) this.entries.delete(k);
    }
  }
}

export interface OpenCodeSessionLock {
  readonly trusted: boolean;
  readonly routeKey: string;
}

/**
 * Enforces OpenCode post-creation trust and Cockpit route lock-in (`service.ts:1868`, `opencode.ts:447`).
 * Refuses flipping a session between controlled and trusted or changing its Cockpit route after creation.
 * Disk-backed under `dataDir` (atomic JSON writes) so process restarts never reset the guard.
 */
export class OpenCodePostCreationGuard {
  private readonly locks = new Map<string, OpenCodeSessionLock>();
  private readonly stateFile?: string;

  constructor(options?: GuardStoreOptions) {
    this.stateFile = resolveGuardFile('opencode-session-locks.json', options);
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    const saved = readGuardJson<{ version?: number; locks?: Record<string, OpenCodeSessionLock> }>(this.stateFile);
    if (saved?.version === 1 && saved.locks && typeof saved.locks === 'object') {
      for (const [key, val] of Object.entries(saved.locks)) {
        if (val && typeof val.trusted === 'boolean' && typeof val.routeKey === 'string') {
          this.locks.set(key, { trusted: val.trusted, routeKey: val.routeKey });
        }
      }
    }
  }

  private persist(): void {
    if (!this.stateFile) return;
    writeGuardJsonAtomic(this.stateFile, {
      version: 1,
      locks: Object.fromEntries(this.locks.entries()),
    });
  }

  verify(sessionId: string, lock: OpenCodeSessionLock): void {
    if (!this.locks.has(sessionId) && this.stateFile) {
      this.loadFromDisk();
    }
    const prior = this.locks.get(sessionId);
    if (!prior) {
      this.locks.set(sessionId, lock);
      this.persist();
      return;
    }
    if (prior.trusted !== lock.trusted) {
      throw Object.assign(
        new Error(`OpenCode session '${sessionId}' is locked to trust mode '${prior.trusted ? 'trusted' : 'controlled'}' and cannot flip after creation. Start a fresh agent. Nothing was sent.`),
        { code: 'OPENCODE_TRUST_LOCKED' },
      );
    }
    if (prior.routeKey !== lock.routeKey) {
      throw Object.assign(
        new Error(`OpenCode session '${sessionId}' is bound to route '${prior.routeKey}' and cannot switch to '${lock.routeKey}'. Start a fresh agent. Nothing was sent.`),
        { code: 'OPENCODE_ROUTE_LOCKED' },
      );
    }
  }

  get(sessionId: string): OpenCodeSessionLock | undefined {
    if (!this.locks.has(sessionId) && this.stateFile) {
      this.loadFromDisk();
    }
    return this.locks.get(sessionId);
  }
}

/** Native executable check for OpenCode: direct `.exe` on Windows, zero shell/JS wrappers unless explicit test stand-in. */
export function assertOpenCodeNativeExecutable(
  bin: ResolvedBinary,
  opts: { readonly testOnlyLauncher?: boolean; readonly platform?: NodeJS.Platform } = {},
): void {
  const plat = opts.platform ?? process.platform;
  if (!path.isAbsolute(bin.path)) {
    throw Object.assign(
      new Error('OpenCode requires an absolute path to its direct native executable. Nothing was sent.'),
      { code: 'UNSUPPORTED' },
    );
  }
  if (bin.needsShell || bin.unavailableReason) {
    throw Object.assign(
      new Error('OpenCode requires the supported direct native executable. Command wrappers and shell shims are not started. Nothing was sent.'),
      { code: 'UNSUPPORTED' },
    );
  }
  if (!opts.testOnlyLauncher) {
    if (bin.prefixArgs?.length) {
      throw Object.assign(
        new Error('OpenCode requires a direct native executable without launcher prefix arguments. Nothing was sent.'),
        { code: 'UNSUPPORTED' },
      );
    }
    if (plat === 'win32' && !/\.exe$/i.test(bin.path)) {
      throw Object.assign(
        new Error('OpenCode on Windows requires a direct native .exe executable. Command wrappers and JavaScript launchers are not started. Nothing was sent.'),
        { code: 'UNSUPPORTED' },
      );
    }
  }
}

/** Formats OpenCode bundled Code Mode (`tool.name === 'execute'`) approval warning clearly for human review. */
export function describeOpenCodeApproval(tool: AcpToolCall, kind: string, cwd: string, extraNote?: string): { readonly codeMode: boolean; readonly detail: string } {
  const codeMode = tool.name === 'execute';
  const operation = codeMode
    ? 'Run an OpenCode Code Mode program'
    : kind === 'switch_mode'
      ? 'Switch OpenCode mode'
      : kind === 'execute'
        ? 'Run a command'
        : ['edit', 'delete', 'move'].includes(kind)
          ? 'Change files'
          : 'Use a tool';
  const parts = [
    `${operation} in ${cwd}. OpenCode runs approved operations with your account's access.`,
    ...(extraNote ? [extraNote] : []),
    ...(codeMode ? ['One execute approval can run several tools from your MCP servers (bundled Code Mode).'] : []),
  ];
  return { codeMode, detail: parts.join(' ') };
}

// ---------------------------------------------------------------------------
// 4. Local · Hermes (`hermes acp`) dialect helpers
// ---------------------------------------------------------------------------

/**
 * Tracks whether each Hermes session has ever been handed an MCP server, so on resume we NEVER
 * send `mcpServers: []` (which causes Hermes to silently retain earlier servers). Instead, we
 * inject an empty tool bridge server or refuse fail-closed with `HERMES_MCP_KEPT`.
 * Disk-backed under `dataDir` (atomic JSON writes) so process restarts never reset the guard.
 */
export class HermesMcpRetentionGuard {
  private readonly everHanded = new Set<string>();
  private readonly stateFile?: string;

  constructor(options?: GuardStoreOptions) {
    this.stateFile = resolveGuardFile('hermes-mcp-retention.json', options);
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    const saved = readGuardJson<{ version?: number; handed?: unknown }>(this.stateFile);
    if (saved?.version === 1 && Array.isArray(saved.handed)) {
      for (const key of saved.handed) {
        if (typeof key === 'string' && key) this.everHanded.add(key);
      }
    }
  }

  private persist(): void {
    if (!this.stateFile) return;
    writeGuardJsonAtomic(this.stateFile, {
      version: 1,
      handed: [...this.everHanded],
    });
  }

  markHanded(sessionKey: string): void {
    if (!this.everHanded.has(sessionKey)) {
      this.everHanded.add(sessionKey);
      this.persist();
    }
  }

  wasHanded(sessionKey: string): boolean {
    if (!this.everHanded.has(sessionKey) && this.stateFile) {
      this.loadFromDisk();
    }
    return this.everHanded.has(sessionKey);
  }

  /**
   * Resolves MCP servers for Hermes, enforcing:
   * 1. Empty-bridge retention workaround on resume when `everHanded` is true and server list would be empty.
   * 2. Pre-launch 16-server (`HERMES_MCP_MAX`) and 64 KB (`HERMES_MCP_MAX_CHARS`) hard caps.
   */
  resolveAndValidate(
    sessionKey: string,
    input: AcpSessionPolicyInput,
    init: unknown,
  ): AcpMcpResolution {
    const mcpRecord: RuntimeSpec['mcpServers'] = {};
    for (const [name, def] of Object.entries(input.mcpServers ?? {})) {
      if (def.type === 'stdio') {
        mcpRecord[name] = { type: 'stdio', command: def.command ?? '', args: [...(def.args ?? [])], env: { ...(def.env ?? {}) } };
      } else {
        mcpRecord[name] = { type: def.type, url: def.url ?? '', headers: { ...(def.headers ?? {}) } };
      }
    }
    const bridge = input.toolBridge
      ? { name: input.toolBridge.name, command: input.toolBridge.command, args: [...input.toolBridge.args], env: { ...input.toolBridge.env }, folder: input.toolBridge.folder ?? '' }
      : undefined;

    const handed = acpHandedMcpServers({ toolBridge: bridge, mcpServers: mcpRecord }, init);
    const servers: Array<AcpMcpServer | AcpRemoteMcpServer> = [...handed.servers];
    let usedEmptyBridge = false;

    if (servers.length === 0 && (this.wasHanded(sessionKey) || Boolean(input.nativeId && this.wasHanded(input.nativeId)))) {
      if (input.emptyBridge) {
        servers.push({
          name: input.emptyBridge.name || TOOL_BRIDGE_NAME,
          command: input.emptyBridge.command,
          args: [...input.emptyBridge.args],
          env: Object.entries(input.emptyBridge.env).map(([name, value]) => ({ name, value })),
        });
        usedEmptyBridge = true;
      } else {
        throw Object.assign(
          new Error('Hermes retains previously handed MCP servers when resumed with an empty server list, and no empty tool bridge is available to clear them. Nothing was sent.'),
          { code: 'HERMES_MCP_KEPT' },
        );
      }
    }

    // Enforce Hermes's 16-server and 64 KB limits BEFORE launching / sending `session/new` or `session/load`.
    const namedCount = Object.keys(input.mcpServers ?? {}).length;
    const every = Boolean(input.config?.mcp?.includes('*'));
    const limitProblem = hermesMcpLimitProblem(servers, namedCount, every);
    if (limitProblem) {
      throw Object.assign(
        new Error(`${limitProblem} Nothing was sent.`),
        { code: 'HERMES_MCP_CAP_EXCEEDED', serverCount: servers.length, chars: acpMcpListChars(servers), maxServers: HERMES_MCP_MAX, maxChars: HERMES_MCP_MAX_CHARS },
      );
    }

    if (servers.length > 0 && !usedEmptyBridge) {
      this.markHanded(sessionKey);
      if (input.nativeId) this.markHanded(input.nativeId);
    }

    return {
      servers,
      ownerNames: handed.owner,
      leftOut: handed.leftOut,
      ...(usedEmptyBridge ? { usedEmptyBridge: true } : {}),
    };
  }
}

/** Pure pre-launch check for Hermes MCP caps (callable even before `initialize` for stdio servers). */
export function assertHermesPreLaunchMcpCaps(input: Pick<AcpSessionPolicyInput, 'toolBridge' | 'mcpServers' | 'config'>): void {
  const servers: Array<{ name: string; command?: string; args?: readonly string[]; env?: unknown; url?: string; headers?: unknown }> = [];
  if (input.toolBridge) {
    servers.push({
      name: input.toolBridge.name,
      command: input.toolBridge.command,
      args: [...input.toolBridge.args],
      env: Object.entries(input.toolBridge.env).map(([name, value]) => ({ name, value })),
    });
  }
  for (const [name, def] of Object.entries(input.mcpServers ?? {})) {
    if (servers.some((s) => s.name === name)) continue;
    if (def.type === 'stdio') {
      servers.push({
        name,
        command: def.command ?? '',
        args: [...(def.args ?? [])],
        env: Object.entries(def.env ?? {}).map(([k, v]) => ({ name: k, value: v })),
      });
    } else {
      servers.push({
        name,
        url: def.url ?? '',
        headers: Object.entries(def.headers ?? {}).map(([k, v]) => ({ name: k, value: v })),
      });
    }
  }
  const problem = hermesMcpLimitProblem(servers, Object.keys(input.mcpServers ?? {}).length, Boolean(input.config?.mcp?.includes('*')));
  if (problem) {
    throw Object.assign(
      new Error(`${problem} Nothing was sent.`),
      { code: 'HERMES_MCP_CAP_EXCEEDED', serverCount: servers.length, chars: acpMcpListChars(servers), maxServers: HERMES_MCP_MAX, maxChars: HERMES_MCP_MAX_CHARS },
    );
  }
}

// ---------------------------------------------------------------------------
// Declarative `AcpDialect` contract & table
// ---------------------------------------------------------------------------

export interface AcpDialect {
  readonly key: AcpDialectKey;
  readonly providerId: ProviderId;
  readonly localBackend?: LocalSubBackend;
  readonly label: string;
  readonly capabilities: ProviderCapabilities;
  readonly cliContract?: CliContract;
  readonly allowedModes: readonly string[];
  readonly disconnectState: 'unknown';
  readonly expectedAgentName?: string;
  readonly resumeMethodPreference: readonly ('session/resume' | 'session/load')[];
  readonly clientInfoName: string;
  readonly clientInfoVersion: string;
  buildArgs(input: AcpSessionPolicyInput): string[];
  validateOpen(spec: SessionOpenSpec, input: AcpSessionPolicyInput): void;
  effectiveApprovals(config: ManagedConfig | undefined, confinement: ConfinementMode): Approvals;
  isReviewOnly(config: ManagedConfig | undefined, confinement: ConfinementMode): boolean;
  closedPaths(input: AcpSessionPolicyInput): readonly string[];
  allowsFetch(config: ManagedConfig | undefined, confinement: ConfinementMode): boolean;
  describeApproval(ctx: AcpPermissionContext, cwd: string): { readonly detail: string; readonly codeMode?: boolean };
  resolveMcpServers(input: AcpSessionPolicyInput, init: unknown, retentionGuard?: HermesMcpRetentionGuard): AcpMcpResolution;
  /** Optional Antigravity probe cleanup hook (deletes ONLY throwaway probe files in dedicated temp probe dir). */
  cleanupProbeArtifacts?: typeof cleanupProbeArtifacts;
  /** Optional Grok async model listing (non-blocking, replaces `spawnSync`). */
  listModelsAsync?: (bin: ResolvedBinary, cwd: string, env: NodeJS.ProcessEnv, runner?: AsyncCommandRunner) => Promise<RuntimeModel[]>;
}

function defaultManagedConfig(confinement: ConfinementMode, config?: ManagedConfig): ManagedConfig {
  const access = confinement === 'project-restricted' || confinement === 'read-only' ? 'restricted' : 'standard';
  const approvals: Approvals = confinement === 'trusted' ? 'trusted' : config?.approvals ?? 'ask';
  const role = confinement === 'read-only' ? 'review' : config?.role ?? (config?.policy === 'workspace' ? 'edit' : 'review');
  const policy = role === 'edit' || role === 'test' ? 'workspace' : 'review';
  const network = config?.network ?? (confinement === 'project-restricted' || confinement === 'read-only' ? 'off' : 'on');
  const trustRuntime = config?.trustRuntime ?? (confinement === 'trusted');
  if (config) {
    return { ...config, model: config.model || 'default', policy, role, access, approvals, network, trustRuntime };
  }
  return { model: 'default', policy, role, access, approvals, network, trustRuntime };
}

function defaultMcpResolution(input: AcpSessionPolicyInput, init: unknown, excludeBridge = false): AcpMcpResolution {
  const mcpRecord: RuntimeSpec['mcpServers'] = {};
  for (const [name, def] of Object.entries(input.mcpServers ?? {})) {
    if (def.type === 'stdio') {
      mcpRecord[name] = { type: 'stdio', command: def.command ?? '', args: [...(def.args ?? [])], env: { ...(def.env ?? {}) } };
    } else {
      mcpRecord[name] = { type: def.type, url: def.url ?? '', headers: { ...(def.headers ?? {}) } };
    }
  }
  const bridge = !excludeBridge && input.toolBridge
    ? { name: input.toolBridge.name, command: input.toolBridge.command, args: [...input.toolBridge.args], env: { ...input.toolBridge.env }, folder: input.toolBridge.folder ?? '' }
    : undefined;
  const handed = acpHandedMcpServers({ toolBridge: bridge, mcpServers: mcpRecord }, init);
  return { servers: handed.servers, ownerNames: handed.owner, leftOut: handed.leftOut };
}

export const ANTIGRAVITY_ACP_DIALECT: AcpDialect = {
  key: 'antigravity',
  providerId: 'antigravity',
  label: 'Antigravity',
  capabilities: {
    streaming: true,
    cooperativeStop: true,
    interactiveApprovals: true,
    interactiveQuestions: true,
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
  },
  cliContract: AGY_CONTRACT,
  // LIVE-ASSUMPTION (LIVE-CHECK-3-AGY-ACP): `agy acp` default/plan/`request-review` modes ask before acting.
  allowedModes: ['default', 'plan', 'request-review'],
  disconnectState: 'unknown',
  resumeMethodPreference: ['session/load'],
  clientInfoName: 'lattice-aspect',
  clientInfoVersion: 'agy-acp/3',
  buildArgs(input) {
    // LIVE-ASSUMPTION (LIVE-CHECK-3-AGY-ACP): `agy acp` accepts optional `--model` and `--effort`.
    const args = ['acp'];
    if (input.config?.model && input.config.model !== 'default') args.push(`--model=${input.config.model}`);
    if (input.config?.effort) args.push(`--effort=${input.config.effort}`);
    return args;
  },
  validateOpen(_spec, _input) {
    // Project Restricted routes in Phase 0 to `antigravity-perturn-driver.ts` inside `AcpDriver`.
  },
  effectiveApprovals(config, confinement) {
    const cfg = defaultManagedConfig(confinement, config);
    return confinement === 'trusted' ? 'trusted' : cfg.approvals ?? 'ask';
  },
  isReviewOnly(config, confinement) {
    const cfg = defaultManagedConfig(confinement, config);
    if (confinement === 'trusted' || runsTrusted('antigravity', cfg)) return false;
    return !editingTools('antigravity', cfg);
  },
  closedPaths() {
    return [];
  },
  allowsFetch(config, confinement) {
    if (confinement === 'project-restricted' || confinement === 'read-only') return false;
    return (config?.network ?? 'on') === 'on';
  },
  describeApproval(ctx, cwd) {
    const action = ctx.kind === 'execute' ? 'Run a command' : ['edit', 'delete', 'move'].includes(ctx.kind) ? 'Change files' : 'Use a tool';
    return { detail: `${action} in ${cwd} via Antigravity ACP.${ctx.detailNote ? ` ${ctx.detailNote}` : ''}` };
  },
  resolveMcpServers(input, init) {
    return defaultMcpResolution(input, init, false);
  },
  cleanupProbeArtifacts,
  listModelsAsync: listAgyModelsAsync,
};

export const GROK_ACP_DIALECT: AcpDialect = {
  key: 'grok',
  providerId: 'grok',
  label: 'Grok',
  capabilities: {
    streaming: true,
    cooperativeStop: true,
    interactiveApprovals: true,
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
    confinementModes: ['standard-local', 'trusted'],
  },
  cliContract: GROK_CONTRACT,
  allowedModes: ASKING_MODES,
  disconnectState: 'unknown',
  resumeMethodPreference: ['session/load'],
  clientInfoName: 'lattice-aspect',
  clientInfoVersion: 'grok-acp/3',
  buildArgs(input) {
    const cfg = defaultManagedConfig(input.confinement, input.config);
    const mcpRecord: RuntimeSpec['mcpServers'] = {};
    for (const [name, def] of Object.entries(input.mcpServers ?? {})) {
      if (def.type === 'stdio') mcpRecord[name] = { type: 'stdio', command: def.command ?? '', args: [...(def.args ?? [])], env: { ...(def.env ?? {}) } };
      else mcpRecord[name] = { type: def.type, url: def.url ?? '', headers: { ...(def.headers ?? {}) } };
    }
    return grokArgs(
      {
        config: cfg,
        protectedRoots: [...(input.protectedRoots ?? [])],
        toolBridge: input.toolBridge
          ? { name: input.toolBridge.name, command: input.toolBridge.command, args: [...input.toolBridge.args], env: { ...input.toolBridge.env }, folder: input.toolBridge.folder ?? '' }
          : undefined,
        vaultRead: input.vaultRead ? { path: input.vaultRead.path } : undefined,
        vaultWrite: input.vaultWrite
          ? ({ path: input.vaultWrite.path, ...(input.vaultWrite.writer !== undefined ? { writer: input.vaultWrite.writer } : {}) } as RuntimeSpec['vaultWrite'])
          : undefined,
        mcpServers: mcpRecord,
      },
      input.home ?? os.homedir(),
    );
  },
  validateOpen(spec, _input) {
    if (spec.confinement === 'project-restricted' || spec.confinement === 'read-only') {
      throw Object.assign(
        new Error('Grok sandbox is not enforced on Windows and supports Standard Local or Trusted only. Nothing was sent.'),
        { code: 'CONFINEMENT_UNSUPPORTED' },
      );
    }
  },
  effectiveApprovals(config, confinement) {
    return confinement === 'trusted' ? 'trusted' : effectiveApprovals('grok', defaultManagedConfig(confinement, config));
  },
  isReviewOnly(config, confinement) {
    const cfg = defaultManagedConfig(confinement, config);
    if (confinement === 'trusted') return false;
    return grokRoleRefuses(cfg);
  },
  closedPaths(input) {
    return grokClosedFiles(input.home ?? os.homedir());
  },
  allowsFetch(config, confinement) {
    return effectiveNetwork(defaultManagedConfig(confinement, config)) === 'on';
  },
  describeApproval(ctx, cwd) {
    const action = ctx.kind === 'execute' ? 'Run a command' : ['edit', 'delete', 'move'].includes(ctx.kind) ? 'Change files' : 'Use a tool';
    return {
      detail: `${action} in ${cwd}. Grok runs as you on Windows: an approved command is not confined.${ctx.detailNote ? ` ${ctx.detailNote}` : ''}`,
    };
  },
  resolveMcpServers(input, init) {
    return defaultMcpResolution(input, init, false);
  },
  listModelsAsync: listGrokModelsAsync,
};

export const OPENCODE_ACP_DIALECT: AcpDialect = {
  key: 'opencode',
  providerId: 'opencode',
  label: 'OpenCode',
  capabilities: {
    streaming: true,
    cooperativeStop: true,
    interactiveApprovals: true,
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
    confinementModes: ['standard-local', 'trusted'],
  },
  allowedModes: ['default', 'ask', 'build', 'plan'],
  disconnectState: 'unknown',
  expectedAgentName: 'opencode',
  resumeMethodPreference: ['session/resume', 'session/load'],
  clientInfoName: 'lattice-aspect',
  clientInfoVersion: 'opencode-acp/3',
  buildArgs() {
    return ['acp'];
  },
  validateOpen(spec, input) {
    if (spec.confinement === 'project-restricted' || spec.confinement === 'read-only') {
      throw Object.assign(
        new Error('OpenCode supports Private Standard Local and Trusted only; Project Restricted is unavailable. Nothing was sent.'),
        { code: 'CONFINEMENT_UNSUPPORTED' },
      );
    }
    const cfg = defaultManagedConfig(spec.confinement, input.config);
    if (cfg.network !== 'on' || cfg.domains?.length) {
      throw Object.assign(
        new Error('OpenCode Private Standard Local requires Network On and cannot enforce Network Off or destination limits. Nothing was sent.'),
        { code: 'UNSUPPORTED' },
      );
    }
  },
  effectiveApprovals(config, confinement) {
    return confinement === 'trusted' ? 'trusted' : effectiveApprovals('opencode', defaultManagedConfig(confinement, config));
  },
  isReviewOnly(config, confinement) {
    if (confinement === 'trusted') return false;
    return !editingTools('opencode', defaultManagedConfig(confinement, config));
  },
  closedPaths() {
    return [];
  },
  allowsFetch() {
    return true;
  },
  describeApproval(ctx, cwd) {
    return describeOpenCodeApproval(ctx.tool, ctx.kind, cwd, ctx.detailNote);
  },
  resolveMcpServers(input, init) {
    // OpenCode passes the tool bridge via private OPENCODE_CONFIG (`codemode: false`), not ACP `mcpServers`.
    return defaultMcpResolution(input, init, true);
  },
};

export const HERMES_ACP_DIALECT: AcpDialect = {
  key: 'local-hermes',
  providerId: 'local',
  localBackend: 'hermes',
  label: 'Hermes',
  capabilities: {
    streaming: true,
    cooperativeStop: true,
    interactiveApprovals: true,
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
    confinementModes: ['standard-local', 'trusted'],
  },
  allowedModes: ['default'],
  disconnectState: 'unknown',
  expectedAgentName: 'hermes-agent',
  resumeMethodPreference: ['session/load'],
  clientInfoName: 'lattice-aspect',
  clientInfoVersion: 'hermes-acp/3',
  buildArgs() {
    return ['acp'];
  },
  validateOpen(spec, input) {
    if (spec.confinement === 'project-restricted' || spec.confinement === 'read-only') {
      throw Object.assign(
        new Error('Local · Hermes runs via your Hermes gateway and supports Standard Local or Trusted only. Nothing was sent.'),
        { code: 'CONFINEMENT_UNSUPPORTED' },
      );
    }
    // Enforce 16-server and 64 KB MCP caps BEFORE launching `hermes acp`.
    assertHermesPreLaunchMcpCaps(input);
  },
  effectiveApprovals(config, confinement) {
    return confinement === 'trusted' ? 'trusted' : effectiveApprovals('local', defaultManagedConfig(confinement, config));
  },
  isReviewOnly(config, confinement) {
    if (confinement === 'trusted') return false;
    return hermesRoleRefuses(defaultManagedConfig(confinement, config));
  },
  closedPaths() {
    return [];
  },
  allowsFetch() {
    return true;
  },
  describeApproval(ctx, cwd) {
    const action = ctx.kind === 'execute' ? 'Run a command' : ['edit', 'delete', 'move'].includes(ctx.kind) ? 'Change files' : 'Use a tool';
    return {
      detail: `${action} in ${cwd}. Hermes runs as you: an approved command or edit is not confined.${ctx.detailNote ? ` ${ctx.detailNote}` : ''}`,
    };
  },
  resolveMcpServers(input, init, retentionGuard) {
    if (retentionGuard) {
      return retentionGuard.resolveAndValidate(input.sessionId, input, init);
    }
    assertHermesPreLaunchMcpCaps(input);
    return defaultMcpResolution(input, init, false);
  },
};

export const ACP_DIALECTS: Readonly<Record<AcpDialectKey, AcpDialect>> = {
  antigravity: ANTIGRAVITY_ACP_DIALECT,
  grok: GROK_ACP_DIALECT,
  opencode: OPENCODE_ACP_DIALECT,
  'local-hermes': HERMES_ACP_DIALECT,
};

export {
  AGY_CONTRACT,
  ASKING_MODES,
  GROK_CONTRACT,
  HERMES_MCP_MAX,
  HERMES_MCP_MAX_CHARS,
  agyVersion,
  grokOpen,
  grokVersion,
  openCodeManagedEnvironment,
  openCodeManagedProfile,
  openCodeTrustedEnvironment,
  prepareOpenCodePrivateProfile,
  type OpenCodeLocalRoute,
};
