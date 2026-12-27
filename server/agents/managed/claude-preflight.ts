import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { AccountInfo } from '@anthropic-ai/claude-agent-sdk';
import { resolveBinary, spawnArgs, type ResolvedBinary } from '../../providers/common.js';
import { runCliOffThread } from '../../providers/cli-thread.js';
import { coded } from '../../lib/http.js';
import { parseClaudeAuthStatus } from './sign-in-probes.js';
import { ownedProcess } from './owned-process.js';
import { runtimeEnvironment } from './runtime-environment.js';
import { pinRuntimeBinary, type RuntimePin } from './binary-identity.js';
import { supportedManagedPath } from './path-policy.js';
import { versionLine } from './cli-checks.js';
import { probeKey } from './version-probe.js';
import { GUIDE_RUNTIMES } from '../../../shared/guide.js';
import { SUPPORTED_TOOLS } from '../../../shared/setup.js';
import { resolveInstallChannel } from '../../../shared/install-channel.js';

export type ClaudeAuthRoute = { apiProvider: 'firstParty'; apiKeySource: 'ANTHROPIC_API_KEY'; tokenSource?: never; credential?: never } | { apiProvider: 'firstParty'; apiKeySource: 'none'; tokenSource: string; credential?: never } | { apiProvider: 'firstParty'; credential: 'subscription-oauth'; subscriptionType: 'Claude Max' | 'Claude Pro' | 'Claude Ultra'; apiKeySource?: never; tokenSource?: never } | { apiProvider: 'firstParty'; credential: 'subscription-oauth'; selection: 'claude.ai'; apiKeySource?: never; tokenSource?: never };
/** The everyday subscription profile (2026-10-10): the user's own Claude configuration and sign-in, used in place,
 * with the restricted preset the isolated trial accepted live (safe mode, no plugins, skills, hooks or slash commands). */
export function claudeSubscriptionProfile(source: NodeJS.ProcessEnv = process.env): ClaudeRuntimeProfile {
  const tempDir = path.join(os.tmpdir(), 'agentic-os-claude');
  fs.mkdirSync(tempDir, { recursive: true });
  return { home: longPath(path.resolve(source.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), '.claude'))), userHome: longPath(path.resolve(os.homedir())), tempDir: longPath(tempDir) };
}
/** Windows spells the temporary folder of an account with a long name, or one with a space, in its short form
 * (JOHNSM~1), which the path rule refuses. Such a spelling is read as the folder it names; any other stays as it is. */
function longPath(p: string): string {
  if (!/~\d/.test(p)) return p;
  try { return fs.realpathSync.native(p); } catch { return p; }
}
/** Only the legacy channel can use an SDK platform package. Avoid resolving even a parent
 * checkout's copy while reporting availability in the installed release. */
export function bundledClaudeBinary(): ResolvedBinary | undefined {
  if (resolveInstallChannel() === 'v2') return undefined;
  try {
    const dir = path.dirname(createRequire(import.meta.url).resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`));
    const exe = path.join(dir, process.platform === 'win32' ? 'claude.exe' : 'claude');
    return fs.existsSync(exe) ? { path: exe, needsShell: false, display: 'claude' } : undefined;
  } catch { return undefined; }
}

/** Why an installed Claude Code is not used for managed turns, when it is not (second review of 2026-11-11: said, never a
 * silent swap to the bundled build): a command wrapper (.cmd or .bat, a non-npm one or an npm shim whose entry was not
 * recognised), whose process tree Agentic OS cannot own and end, or a reason it cannot run at all. */
export function claudeSkipReason(installed: ResolvedBinary | undefined): string | undefined {
  if (!installed) return undefined;
  if (installed.unavailableReason) return installed.unavailableReason.replace(/\.+$/, '');
  if (installed.needsShell) return `${path.basename(installed.path)} is a command wrapper (.cmd or .bat) whose process tree Lattice Aspect cannot own and end, so it does not run managed turns through it; point providers.claudeBinary at Claude Code's executable or its npm entry`;
  return undefined;
}

export function isExplicitClaudeBinary(configuredBinary?: string): boolean {
  const raw = configuredBinary?.trim();
  return Boolean(raw && raw.toLowerCase() !== 'claude');
}

function sameBinary(a: ResolvedBinary, b: ResolvedBinary): boolean {
  try {
    return fs.realpathSync.native(a.path).toLowerCase() === fs.realpathSync.native(b.path).toLowerCase()
      && !a.prefixArgs?.length
      && !b.prefixArgs?.length;
  } catch {
    return false;
  }
}

function configuredClaudeProblem(raw: string, explicit: ResolvedBinary | undefined, substitute = true): string {
  const fix = substitute
    ? 'Point providers.claudeBinary in data/config.json at Claude Code\'s executable or npm entry, or clear the setting to use the bundled build.'
    : 'Point providers.claudeBinary in data/config.json at Claude Code\'s executable or npm entry.';
  if (!explicit) return `Configured providers.claudeBinary (${raw}) was not found or could not be resolved. ${fix}`;
  if (explicit.unavailableReason) return `Configured providers.claudeBinary (${raw}) cannot be used: ${explicit.unavailableReason.replace(/\.+$/, '')}. ${fix}`;
  if (explicit.needsShell) return `Configured providers.claudeBinary (${raw}) resolves to ${path.basename(explicit.path)}, an unrecognised .cmd/.bat command wrapper whose process tree Lattice Aspect cannot own and end. ${fix}`;
  return `Configured providers.claudeBinary (${raw}) cannot be used. ${fix}`;
}

export interface ClaudeBinarySpecShape {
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

/** Converts a `ResolvedBinary` to a `ClaudeBinarySpec` while ALWAYS preserving `needsShell`, `unavailableReason`, and `configured`. */
export function toClaudeBinarySpec(
  binary: ResolvedBinary,
  configured?: boolean,
  kind: 'installed' | 'bundled' = 'installed',
): ClaudeBinarySpecShape {
  return {
    kind,
    path: binary.path,
    ...(binary.prefixArgs?.length ? { prefixArgs: [...binary.prefixArgs] } : {}),
    ...(binary.identityFiles?.length ? { identityFiles: [...binary.identityFiles] } : {}),
    ...(binary.display ? { label: binary.display } : {}),
    needsShell: Boolean(binary.needsShell),
    ...(binary.unavailableReason ? { unavailableReason: binary.unavailableReason } : {}),
    ...(configured !== undefined ? { configured } : {}),
  };
}

export interface SelectClaudeBinaryOptions {
  /** Configured `providers.claudeBinary` value (bare `'claude'` or blank means auto-discover). */
  readonly configuredBinary?: string;
  /** True when an explicit `providers.claudeProfile` is configured. */
  readonly hasExplicitProfile?: boolean;
  /** Data directory used to construct a fail-closed sentinel path when a relative explicit binary cannot be resolved. */
  readonly dataDir: string;
  /** Resolver for an explicit configured binary path (defaults to `resolveBinary`). */
  readonly resolveExplicit?: (raw: string) => ResolvedBinary | undefined;
  /** Resolver for auto-discovered `claude` (defaults to `() => resolveBinary('claude')`). */
  readonly resolveInstalled?: () => ResolvedBinary | undefined;
  /** Resolver for the Agent SDK bundled binary (defaults to `bundledClaudeBinary`). */
  readonly resolveBundled?: () => ResolvedBinary | undefined;
  /**
   * False on the v2 path (the runtime host and the v3 Claude driver, the owner 2026-12-10):
   * the one binary is the configured one or, with nothing configured, the `claude` the app discovers. When that cannot be
   * used, `chosen` carries the plain reason and nothing stands in for it: never the Agent SDK's bundled build, which signs
   * in with whatever account the machine holds, and never another `claude`. Defaults to true (v1's documented order).
   */
  readonly substitute?: boolean;
}

/** The plain refusal when no Claude Code can be used and nothing may stand in for it (v2). */
export function claudeNotFoundReason(discovered: ResolvedBinary | undefined): string {
  if (discovered) {
    const why = claudeSkipReason(discovered) ?? 'it cannot be used';
    return `Claude Code at ${discovered.path} cannot run managed turns: ${why.replace(/\.+$/, '')}. Lattice Aspect runs only the Claude Code it is configured with and does not substitute another build. Point providers.claudeBinary in data/config.json at Claude Code's executable or npm entry.`;
  }
  return `Claude Code is not installed on this PC, and Lattice Aspect runs only Claude Code itself, never a stand-in build. ${CLAUDE_INSTALL_STEPS} If Claude Code is already installed somewhere Lattice Aspect does not look, set providers.claudeBinary in data/config.json to its claude.exe.`;
}

/**
 * How a newcomer installs Claude Code, in steps (the owner, 2026-12-10; the refusal says exactly how). The
 * page and the sign-in command are the app's own (shared/setup.ts SUPPORTED_TOOLS, shared/guide.ts), so this says what
 * the setup guide says.
 */
export const CLAUDE_INSTALL_STEPS = `To install it: 1. Open ${SUPPORTED_TOOLS.find((t) => t.key === 'claude')?.url ?? 'https://docs.claude.com/en/docs/claude-code'} and run Anthropic’s installer for Windows from that page. 2. In a terminal, run ${GUIDE_RUNTIMES.claude.get.then} and sign in with your Claude subscription. 3. Close and reopen Lattice Aspect, then send the message again.`;

export interface SelectedClaudeBinary {
  readonly chosen: ResolvedBinary | undefined;
  readonly bundled: ResolvedBinary | undefined;
  readonly fallback?: ResolvedBinary;
  readonly installed?: ResolvedBinary;
  readonly configured: boolean;
  readonly configuredBinary?: string;
  readonly problem?: string;
  readonly skipped?: string;
}

/**
 * Shared Claude binary selection used by every path reading `providers.claudeBinary` (`server/app.ts`,
 * `server/runtime-host/host-process.ts`, `server/agents/managed/service.ts`, `warm-up.ts`, `runtimes.ts`, `health/checks.ts`).
 *
 * Three distinct cases (the owner, 2026-12-06, J10-20):
 * 1. Discovered (`!isExplicit`): identical to 0e46b5e3 — uses installed if usable, otherwise bundled (unless explicit profile),
 *    with pre-input fallback-once to bundled only here.
 * 2. Configured and usable (`isExplicit`, resolved and `!claudeSkipReason(explicit)`): runs `explicit` with `bundled: undefined`,
 *    `fallback: undefined`, `configured: true` (never substituted, even on pre-input error).
 * 3. Configured and unusable (`isExplicit`, unresolved or `unavailableReason` or `needsShell`): fails closed with an actionable
 *    `problem` naming `raw`, preserving `needsShell` and `unavailableReason: problem`, with `bundled: undefined`, `fallback: undefined`.
 */
export function selectClaudeBinary(options: SelectClaudeBinaryOptions): SelectedClaudeBinary {
  const raw = options.configuredBinary?.trim() || undefined;
  const isExplicit = isExplicitClaudeBinary(raw);
  if (isExplicit && raw) {
    const resolveExplicit = options.resolveExplicit ?? ((name: string) => resolveBinary(name));
    const explicit = resolveExplicit(raw);
    if (explicit && !claudeSkipReason(explicit)) {
      return {
        chosen: explicit,
        bundled: undefined,
        fallback: undefined,
        installed: explicit,
        configured: true,
        configuredBinary: raw,
      };
    }
    const problem = configuredClaudeProblem(raw, explicit, options.substitute !== false);
    const missingPath = path.isAbsolute(raw)
      ? path.resolve(raw)
      : path.resolve(options.dataDir, '__unresolved_claude_binary__', raw);
    const chosen: ResolvedBinary = explicit
      ? { ...explicit, needsShell: Boolean(explicit.needsShell), unavailableReason: problem }
      : { path: missingPath, needsShell: false, unavailableReason: problem };
    return {
      chosen,
      bundled: undefined,
      fallback: undefined,
      ...(explicit ? { installed: explicit } : {}),
      configured: true,
      configuredBinary: raw,
      problem,
    };
  }
  const resolveInstalled = options.resolveInstalled ?? (() => resolveBinary('claude'));
  const resolveBundled = options.resolveBundled ?? bundledClaudeBinary;
  const discovered = resolveInstalled();
  if (options.substitute === false) {
    // v2: the discovered `claude` or a plain refusal, never the bundled build or another binary in its place.
    const problem = discovered && !claudeSkipReason(discovered) ? undefined : claudeNotFoundReason(discovered);
    const chosen: ResolvedBinary = !problem && discovered
      ? discovered
      : discovered
        ? { ...discovered, needsShell: Boolean(discovered.needsShell), unavailableReason: problem }
        : { path: path.resolve(options.dataDir, '__unresolved_claude_binary__', 'claude'), needsShell: false, unavailableReason: problem };
    return {
      chosen,
      bundled: undefined,
      fallback: undefined,
      ...(discovered ? { installed: discovered } : {}),
      configured: false,
      ...(problem ? { problem } : {}),
    };
  }
  const bundled = options.hasExplicitProfile ? undefined : resolveBundled();
  const skip = claudeSkipReason(discovered);
  const usable = discovered && !skip ? discovered : undefined;
  const chosen = options.hasExplicitProfile ? discovered : (usable ?? bundled ?? discovered);
  const fallback = !options.hasExplicitProfile && usable && bundled && !sameBinary(usable, bundled) ? bundled : undefined;
  const skipped = !options.hasExplicitProfile && skip && bundled ? skip : undefined;
  return {
    chosen,
    bundled,
    ...(fallback ? { fallback } : {}),
    ...(discovered ? { installed: discovered } : {}),
    configured: false,
    ...(skipped ? { skipped } : {}),
  };
}

let sdkBuild: { sdk?: string; claudeCode?: string } | undefined;
/**
 * The Agent SDK this app is built with, read from its own package (2026-11-11): its version and the Claude Code build it
 * ships (`claudeCodeVersion`), so a turn's labels follow an SDK bump with no change here. The package does not export its
 * package.json, so it is read beside the SDK's entry. Fields are absent when it cannot be read.
 */
export function claudeSdkBuild(): { sdk?: string; claudeCode?: string } {
  if (sdkBuild) return sdkBuild;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk')), 'package.json'), 'utf8')) as { version?: unknown; claudeCodeVersion?: unknown };
    sdkBuild = { ...(typeof pkg.version === 'string' ? { sdk: pkg.version } : {}), ...(typeof pkg.claudeCodeVersion === 'string' ? { claudeCode: pkg.claudeCodeVersion } : {}) };
  } catch { sdkBuild = {}; }
  return sdkBuild;
}
/** The capability version a Claude turn records: the build that ran, the SDK and this adapter's revision. */
export const claudeCapabilityVersion = (version: string): string => `claude-${version}/sdk-${claudeSdkBuild().sdk ?? 'unknown'}/v1`;
/** What a Claude Code executable reported for --version: the release in `2.1.285 (Claude Code)`, or the line as it is. */
export const claudeVersion = (stdout: string | undefined): string | undefined => { const line = versionLine(stdout); return line ? (/^(\d+\.\d+\.\d+[^\s()]*)/.exec(line)?.[1] ?? line) : undefined; };

/** Host selection only. Native Claude owns credential lookup; the application never opens auth files. */
export interface ClaudeRuntimeProfile { home: string; userHome: string; tempDir: string; executableSha256?: string }
export function claudeRoute(mode: unknown, route: unknown): ClaudeAuthRoute | undefined {
  if (mode === 'api-key-approved' && route === undefined) return { apiProvider: 'firstParty', apiKeySource: 'ANTHROPIC_API_KEY' };
  const v = route as ClaudeAuthRoute | undefined;
  if (mode === 'provider-approved' && v?.apiProvider === 'firstParty' && v.credential === 'subscription-oauth' && 'selection' in v && v.selection === 'claude.ai' && Object.keys(v).every(k => ['apiProvider', 'credential', 'selection'].includes(k))) return v;
  // Hand-written routes from before the chooser's plan-agnostic record remain valid and keep their existing labels.
  if (mode === 'provider-approved' && v?.apiProvider === 'firstParty' && v.credential === 'subscription-oauth' && 'subscriptionType' in v && ['Claude Max', 'Claude Pro', 'Claude Ultra'].includes(v.subscriptionType) && Object.keys(v).every(k => ['apiProvider', 'credential', 'subscriptionType'].includes(k))) return v;
  if (mode === 'provider-approved' && v?.apiProvider === 'firstParty' && v.apiKeySource === 'none' && typeof v.tokenSource === 'string' && v.tokenSource.trim() && v.tokenSource.length <= 128 && Object.keys(v).every(k => ['apiProvider', 'apiKeySource', 'tokenSource'].includes(k))) return v;
  return undefined;
}

/** A chooser marker is a paired copy of exactly the approved route. Older chooser records named a plan; both shapes
 * remain user-editable, while a route without this marker remains the person's fixed hand-written approval. */
export function isClaudeChooserRoute(route: ClaudeAuthRoute | undefined, marker: unknown): boolean {
  if (route?.credential !== 'subscription-oauth' || !marker || typeof marker !== 'object' || Array.isArray(marker)) return false;
  const value = marker as Record<string, unknown>;
  if (Object.keys(value).length !== 2 || value.choice !== 'subscription' || !value.route || typeof value.route !== 'object' || Array.isArray(value.route)) return false;
  const saved = value.route as Record<string, unknown>, savedRoute = claudeRoute('provider-approved', saved), routeRecord = route as Record<string, unknown>;
  return !!savedRoute && Object.keys(saved).length === Object.keys(routeRecord).length && Object.entries(routeRecord).every(([key, item]) => saved[key] === item);
}

/** Converts a chooser-owned legacy record to the plan-agnostic launch route. Fixed hand-written records are untouched. */
export function selectedClaudeChooserRoute(route: ClaudeAuthRoute | undefined, marker: unknown): ClaudeAuthRoute | undefined {
  return isClaudeChooserRoute(route, marker) ? { apiProvider: 'firstParty', credential: 'subscription-oauth', selection: 'claude.ai' } : route;
}

/** Allowlisted runtime environment, never copied wholesale. Metadata verification is a second independent gate. */
export function claudeEnvironment(source: NodeJS.ProcessEnv, route: ClaudeAuthRoute): NodeJS.ProcessEnv {
  const env = runtimeEnvironment(source);
  if (route.apiKeySource === 'ANTHROPIC_API_KEY') {
    if (!source.ANTHROPIC_API_KEY) throw coded('The Anthropic API key is missing. Set ANTHROPIC_API_KEY for your Windows account and restart Lattice Aspect, or choose Use my Claude subscription in New agent after Claude Code confirms your subscription sign-in.', 'FORBIDDEN');
    env.ANTHROPIC_API_KEY = source.ANTHROPIC_API_KEY;
  }
  return env;
}

/**
 * The subscription route (2026-11-06): the 2.1.285 build reports the account as `{ apiProvider: 'firstParty', tokenSource:
 * 'none' }` on the owner’s PC since Claude rewrote its account profile (`planDisplayName` in place of `subscriptionType`), so an
 * exact subscription match is no longer available from the SDK and left every Claude model list empty. The chooser verifies
 * a fresh claude.ai sign-in before it writes its route. At turn start, the SDK must independently confirm its first-party
 * provider and that no API key is in use. The plan name is informational. For chooser routes the fresh claude.ai check supplies the sign-in method.
 * Old hand-written plan-bearing routes use the same safe account check, so they continue to work after a plan rename.
 */
export function verifyClaudeAccount(account: AccountInfo | undefined, route: ClaudeAuthRoute): void {
  if (route.credential === 'subscription-oauth') {
    if (account?.apiProvider !== 'firstParty') throw coded('Claude Code did not confirm its first-party Claude account for this turn. Nothing was sent.', 'FORBIDDEN');
    if (account.apiKeySource !== undefined && account.apiKeySource !== 'none') throw coded('Claude Code reported an API key in use for this turn. Nothing was sent.', 'FORBIDDEN');
    // A fixed record has no fresh chooser auth-method probe. Preserve its original rejection of another token source.
    if (!('selection' in route) && account.tokenSource && account.tokenSource !== 'none') throw coded('Claude Code reported a different token source for the account configured on this PC. Nothing was sent.', 'FORBIDDEN');
    return;
  }
  if (account?.apiProvider !== route.apiProvider || account.apiKeySource !== route.apiKeySource || (route.tokenSource !== undefined && account.tokenSource !== route.tokenSource) || (route.apiKeySource === 'none' && !route.tokenSource)) throw coded('Claude Code could not confirm the account chosen for this PC. Check the account in New agent and your Claude Code setup, then try again. Nothing was sent.', 'FORBIDDEN');
}

export function selectedClaudeEnvironment(source: NodeJS.ProcessEnv, route: ClaudeAuthRoute, profile: ClaudeRuntimeProfile): NodeJS.ProcessEnv {
  validateClaudeRuntimeProfile(profile);
  return claudeProfileOverlay(claudeEnvironment(source, route), profile);
}

/** Metadata-only validation of the profile directories; it never opens a file within a Claude profile. */
export function validateClaudeRuntimeProfile(profile: ClaudeRuntimeProfile): void {
  if (profile.executableSha256 !== undefined && !/^[a-f0-9]{64}$/.test(profile.executableSha256)) throw coded('Claude can’t start: the program fingerprint in your Claude profile isn’t valid.', 'FORBIDDEN');
  for (const p of [profile.home, profile.userHome, profile.tempDir]) {
    if (!supportedManagedPath(p) || !path.isAbsolute(p) || !fs.statSync(p).isDirectory() || fs.lstatSync(p).isSymbolicLink() || fs.realpathSync.native(p).toLowerCase() !== path.resolve(p).toLowerCase()) throw coded(`Claude can’t start because Lattice Aspect can’t use the folder ${p}. It has to be an ordinary folder on this PC, not a link or a network folder.`, 'FORBIDDEN');
  }
}

/** The selected profile's child environment. Building its overlay does not inspect any Claude sign-in file. */
function claudeProfileOverlay(env: NodeJS.ProcessEnv, profile: ClaudeRuntimeProfile): NodeJS.ProcessEnv {
  const root = path.parse(profile.userHome).root;
  return { ...env, CLAUDE_CONFIG_DIR: profile.home, HOME: profile.userHome, USERPROFILE: profile.userHome, HOMEDRIVE: root.replace(/[\\/]$/, ''), HOMEPATH: profile.userHome.slice(root.length - 1), APPDATA: path.join(profile.userHome, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(profile.userHome, 'AppData', 'Local'), TEMP: profile.tempDir, TMP: profile.tempDir };
}

/**
 * The read-only subscription chooser probe must ask Claude Code in exactly the environment a selected subscription turn
 * receives. In particular, ambient API-key and OAuth-token overrides are absent, while Claude Code keeps its own profile.
 * This only builds an allowlisted environment and profile overlay; it neither validates nor reads private profile files.
 */
export function claudeSubscriptionProbeEnvironment(source: NodeJS.ProcessEnv = process.env, profile: ClaudeRuntimeProfile = claudeSubscriptionProfile(source)): NodeJS.ProcessEnv {
  return claudeProfileOverlay(runtimeEnvironment(source), profile);
}

/** The chooser only writes after this same read-only check. The adapter repeats it for every chooser-owned catalog and
 * turn, in the selected executable/profile environment, because SDK account metadata has no auth-method field. */
export async function verifyClaudeSubscriptionSignIn(binary: ResolvedBinary, source: NodeJS.ProcessEnv, profile: ClaudeRuntimeProfile): Promise<void> {
  const answer = parseClaudeAuthStatus(await runCliOffThread(binary, ['auth', 'status', '--json'], { env: claudeAskEnvironment(binary, claudeSubscriptionProbeEnvironment(source, profile)), timeoutMs: 10_000 }));
  if (answer.signedIn !== 'yes') throw coded('Claude Code did not confirm that you are signed in for this turn. Nothing was sent.', 'FORBIDDEN');
  if (answer.method !== 'claude.ai') throw coded('Claude Code did not confirm its claude.ai subscription sign-in for this turn. Nothing was sent.', 'FORBIDDEN');
  if (answer.apiProvider === 'other') throw coded('Claude Code did not confirm its first-party Claude provider for this turn. Nothing was sent.', 'FORBIDDEN');
}

/** Check external hook suppression; registration alone does not establish callback invocation.
 * customized (2026-10-30, a skills, commands or plugins grant): safe mode is off for the turn, so its report is not required;
 * pluginHooks (a plugins grant): the user's plugins may register hooks. No policy (administrator) hook is ever accepted. */
export function verifyClaudePilotHooks(value: any, grants: { customized?: boolean; pluginHooks?: boolean } = {}): void {
  const p = value?.policy;
  if (!p || p.disabledByPolicy !== false || p.managedOnly !== false || p.pluginOnly !== false || p.allDisabled !== false || p.policyHookCount !== 0 || p.policyUnreadable === true || !grants.customized && value.safeMode?.managedHooksStillApply !== false || !Array.isArray(value.hooks) || !grants.pluginHooks && value.hooks.some((hook: any) => hook.disabled !== true)) throw coded('Claude safe-mode hook policy is incomplete or permits an external hook. No input was submitted.', 'FORBIDDEN');
}

/** The SDK's context schema makes both tool arrays optional, including before the first input.
 * Missing inventory is recorded as unreported, never synthesized as an empty or verified set. */
export function verifyClaudeContextTools(value: { systemTools?: unknown; deferredBuiltinTools?: unknown }, allowed: string[], permitUnreported = false): 'reported' | 'unreported' {
  const bad = () => coded('Claude context tool metadata differs from the restricted tool set this turn allows. No input was submitted.', 'FORBIDDEN');
  if (value.systemTools === undefined && !permitUnreported) throw bad();
  for (const inventory of [value.systemTools, value.deferredBuiltinTools]) if (inventory !== undefined && (!Array.isArray(inventory) || inventory.some(tool => !tool || typeof tool.name !== 'string' || !allowed.includes(tool.name)))) throw bad();
  return value.systemTools === undefined ? 'unreported' : 'reported';
}

/** The environment a Claude executable is asked with: an npm entry run by the desktop app's own executable needs its Node
 * mode. */
export const claudeAskEnvironment = (binary: ResolvedBinary, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => (process.versions.electron && spawnArgs(binary, ['--version']).file === process.execPath ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : env);

/**
 * What each Claude Code executable answered for --version (send speed, 2026-11-12), kept for the service's lifetime as the
 * other runtimes' answers are (version-probe.ts; decision "Turn-start version checks off the event loop, kept per binary"):
 * keyed by probeKey, the size and modification time of every file of the binary's chain, the command and the environment,
 * so an updated Claude Code is asked again at its next turn. Only an answer from a process that exited by itself with code 0
 * and a version is kept; a timeout, an error exit or no version is asked again next time. One run per key at a time.
 * The executable is still pinned by content before every turn (pinRuntimeBinary, its hash kept per file identity).
 */
const CLAUDE_VERSIONS = new Map<string, string>(), CLAUDE_ASKING = new Map<string, Promise<string>>();
/** For tests: forget every kept answer. */
export function forgetClaudeVersions(): void { CLAUDE_VERSIONS.clear(); }

/**
 * The selected executable and argv prefix, pinned by content, and the release it reports for --version (bounded stdout,
 * no prompt or account operation), kept per binary identity (CLAUDE_VERSIONS). Any release runs (2026-11-11): what decides
 * is what its help lists for this turn (claude.ts CLAUDE_CONTRACT) and what it reports back before and after input. One
 * that reports no version is refused.
 */
export async function verifyClaudeBinary(binary: ResolvedBinary, cwd: string, env: NodeJS.ProcessEnv, expectedSha256?: string): Promise<{ pin: RuntimePin; version: string }> {
  const assertPinned = await pinRuntimeBinary(binary, expectedSha256);
  env = claudeAskEnvironment(binary, env);
  const key = probeKey('claude', binary, env), kept = key === undefined ? undefined : CLAUDE_VERSIONS.get(key);
  if (kept) { assertPinned(); return { pin: assertPinned, version: kept }; }
  const shared = key === undefined ? undefined : CLAUDE_ASKING.get(key);
  const asking = shared ?? askClaudeVersion(binary, cwd, env);
  if (key !== undefined && !shared) { CLAUDE_ASKING.set(key, asking); void asking.then(version => { CLAUDE_VERSIONS.set(key, version); }, () => undefined).finally(() => { if (CLAUDE_ASKING.get(key) === asking) CLAUDE_ASKING.delete(key); }); }
  const version = await asking;
  assertPinned(); return { pin: assertPinned, version };
}
/** One --version run: its version, or the refusal (never kept). */
async function askClaudeVersion(binary: ResolvedBinary, cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
  const sp = spawnArgs(binary, ['--version']);
  const child = spawn(sp.file, sp.argv, { cwd, env, windowsHide: true, shell: sp.shell, stdio: ['pipe', 'pipe', 'pipe'] });
  const owner = ownedProcess(child);
  let output = '', invalid = false;
  child.stdout.on('data', (chunk: Buffer) => { if (output.length + chunk.length > 4096) invalid = true; else output += chunk.toString('utf8'); });
  child.stderr.resume(); child.stdin.on('error', () => undefined);
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([owner.exited, new Promise<never>((_, reject) => {
      child.once('error', () => reject(coded('The selected Claude executable could not start.', 'UNAVAILABLE')));
      timer = setTimeout(() => reject(coded('Claude version preflight timed out before submission.', 'UNAVAILABLE')), 5000);
    })]);
    const version = invalid || child.exitCode !== 0 ? undefined : claudeVersion(output);
    if (!version) throw coded(`The selected Claude executable did not report a version${output.trim() ? ` (it printed "${output.trim().slice(0, 40)}")` : ''}, so it could not be checked. No prompt was submitted.`, 'UNAVAILABLE');
    return version;
  } finally { clearTimeout(timer); await owner.close(); }
}
