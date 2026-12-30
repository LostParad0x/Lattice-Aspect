import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec, ToolBridge } from './contract.js';
import { beforeRuntime } from './contract.js';
import { TOOL_BRIDGE_NAME } from './turn-tools.js';
import { codexImageItems } from './tool-pictures.js';
import type { EffectivePolicy, ManagedConfig, RuntimeQuestion, RuntimeModel } from '../../../shared/unified.js';
import type { ResolvedBinary } from '../../providers/common.js';
import { coded } from '../../lib/http.js';
import { PinnedRpc } from './pinned-rpc.js';
import { RpcRequestRefused } from './json-rpc.js';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { canonicalInRoots, canonicalManagedPath, nestedProtectedRoots, supportedManagedPath } from './path-policy.js';
import { isInside, realpathLenient } from '../../lib/paths.js';
import { z } from 'zod';
import { codexRunsTrusted, editingTools, effectiveNetwork } from '../../../shared/access.js';
import { boundText, boundValue } from './record-text.js';

/** Agentic OS's own tools reach Codex as dynamic tools named agentic_os_<name> (2026-10-11). */
export const HOST_TOOL_PREFIX = 'agentic_os_';
/** A host tool call's arguments as its events keep them (2026-12-01, the turn's rows): each string to 400 characters, as the
 * ACP runtimes keep their calls' input (acp-turn.ts ACP_INPUT). */
export const hostRecord = (args: unknown): { arguments?: Record<string, unknown> } => {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {};
  const kept = boundValue(args, 400, 16, 2) as Record<string, unknown>;
  return Object.keys(kept).length ? { arguments: kept } : {};
};
/** A host tool's answer as its completed event keeps it: 2,000 characters, outputCut when it was longer. */
export const hostOutput = (text: unknown): { output?: string; outputCut?: true } => {
  if (typeof text !== 'string' || !text.trim()) return {};
  const b = boundText(text, 2000);
  return { output: b.text, ...(b.cut ? { outputCut: true as const } : {}) };
};
/** At most this many of a turn's subagent items are recorded in Runtime activity (second review, 2026-11-11). */
export const SUBAGENT_RECORDS = 500;
/** Standard Local, review role, network on: full reads and network, no writes (Codex's read-only sandbox has no network setting). */
export const STANDARD_READ_PROFILE = 'agentic-os-standard-read';
/**
 * Trusted (the owner, 2026-11-10; "Set them as Trusted for my system"): Codex's own full
 * access. The values are the app-server schema's as 0.160.0 and 0.167.0 generate it (`codex app-server generate-ts
 * --experimental`), and each Codex's own schema must offer them before a turn (codex-contract.ts): thread/start and
 * thread/resume take `sandbox` as a SandboxMode ("read-only" | "workspace-write" | "danger-full-access") and
 * `approvalPolicy` as an AskForApproval ("untrusted" | "on-request" | granular | "never"); the response reports the effective `sandbox` as a SandboxPolicy, { type: "dangerFullAccess" } for this mode, and the
 * `approvalPolicy`. Its CLI's --dangerously-bypass-approvals-and-sandbox ("Skip all confirmation prompts and execute commands
 * without sandboxing") is the same pair, and the Codex app's own Full access turn on this PC recorded it
 * (docs/NATIVE-AGENTS-EXPERIMENTS.md, E6: danger-full-access / never). The runtime must report all three back, the
 * reviewer still "user", before any input is sent.
 */
export const CODEX_FULL_ACCESS = { sandbox: 'danger-full-access', approvalPolicy: 'never', reported: 'dangerFullAccess' } as const;
/** Whether a turn runs Trusted: Standard Local and approvals Trusted, in any role, as Claude offers it (the owner, 2026-11-10). With no sandbox a Review or Coordinate agent's commands can write, whatever its role
 * says; its card says so. Project Restricted never runs it (shared/access.ts does not offer it there). */
export const codexTrusted = (config: Partial<Pick<ManagedConfig, 'access' | 'approvals'>>): boolean => codexRunsTrusted(config);
import { codexEnvironment, verifyCodexAccount, verifyCodexInventories, verifiedContextServer, type CodexAuthRoute } from './codex-policy.js';
import { contextBridgeEnvironment, fixtureEnvironment } from './runtime-environment.js';
import { startAttachedCodexThread } from './codex-thread.js';
import { requireCodexAttachments, codexBinaryIdentity, codexCapabilityVersion, codexContractChecks, codexReportedVersion, codexTurnUses, codexVersionRan, requireCodexContract, unreadOverrides, type ContractGap } from './codex-contract.js';
import { programOf, reportRuntimeVersion } from './runtime-versions.js';
/** A Codex release's whole contract check as the record of versions seen keeps it (three ways; never "passed" for a gap). */
const codexCheckResult = (gaps: readonly ContractGap[]) => (gaps.length ? { result: 'missing' as const, missing: gaps.slice(0, 20).map(g => g.what) } : { result: 'passed' as const });
import { CODEX_CONFINED_OFF, codexFeatureNotes, codexFeatureRule, confinedFeatureSwitches, type CodexFeatureReading } from './codex-features.js';
import { trialEnvironment, trialLaunchArgs, trialOverrides, verifyTrialCompanions, verifyTrialFiles, verifyTrialConfiguration, verifyTrialFeatures, TRIAL_ENABLED_FEATURES, type CodexTrialProfile } from './codex-trial.js';
import { catalogWithoutSubagents, companionFiles, listedSkills, mcpOffArgs, NO_DISABLES, noSubagentArgs, noSubagentDepth, profileLaunchArgs, profileOverrides, readDisables, readPluginSkills, settledSkills, trustedLaunchArgs, withoutBackendSkills, type CodexDisables, type CodexSubscriptionProfile } from './codex-profile.js';
import { probeRestricted, RESTRICTED_PROFILE, restrictedInstructions, restrictedReads, STANDARD_WRITE_PROFILE, standardWriteLaunchArgs, standardWriteProfile, verifyRestrictedConfig, verifyStandardWriteConfig, type RestrictedPlan, type RestrictedProbe, type StandardWritePlan } from './codex-access.js';
import type { AccessAvailability } from '../../../shared/access.js';
import { detectNodeToolchain, NODE_SANDBOX_OPTIONS, type NodeToolchain } from './codex-toolchain.js';
import { GIT_TOOLS, gitBrokerEnvironment, hostGit, isGitTool, runGitTool } from './git-broker.js';
import { runtimeJobs } from './runtime-job.js';
import fs from 'node:fs';
import { CODEX_JS_SERVER, CODEX_JS_TOOLS, CODEX_PROVEN_LIVE, TOOL_GRANTS, codexGrantBackend, codexGrantFeatures, type ToolBackendStatus } from '../../../shared/tools.js';
import { codexCommandEscalation, codexEscalationAnswer, codexFileEdits, codexFileEscalation, type CodexFileEdit } from './codex-escalation.js';
import { ELICITATION_METHOD, elicitationAnswer, elicitationRefusal, planElicitation } from './codex-elicitation.js';
import { codexSignal } from './limit-signals.js';
import { shownPath } from './mcp-servers.js';
import { MCP_WAIT_NAMED, MCP_WAIT_SHOWN_MS } from '../../../shared/timing.js';
import { acpSecretValues, withoutSecrets } from './acp-turn.js';

/** What a Trusted turn's policy says of its MCP servers until the thread's listing beside the turn has come (mcp-reach,
 * 2026-11-14), replaced then by their count. */
export const MCP_BESIDE_WORDS = 'its MCP servers (listed beside the turn)';
/** What Codex says in a warning or of a server whose start failed, as a line shows it (mcp-reach, 2026-11-13): Rust's type
 * names left out, each address as Connections shows it (scheme, host, port and path, a part that may be a key hidden;
 * never credentials, a query or a fragment), the home folder as ~ (as Connections shows a file), one line, cut at 240. */
export function shownCodexText(text: string, home = os.homedir()): string {
  const address = (raw: string) => { const tail = /[.,;:]+$/.exec(raw)?.[0] ?? ''; try { const u = new URL(raw.slice(0, raw.length - tail.length)); return `${u.protocol}//${u.host}${shownPath(u)}${tail}`; } catch { return '[address]'; } };
  const homeless = home ? text.replace(new RegExp(home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '~') : text;
  return homeless.replace(/\s*\[[A-Za-z0-9_:<>, ]{8,}\]/g, '').replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s)'"\]]+/gi, address).replace(/\s+/g, ' ').trim().slice(0, 240);
}

/** Features one turn needs: its grants', and MCP approvals as elicitations once any MCP server is on (never "always allow"). */
export const codexTurnFeatures = (grants: ManagedConfig['grants'], mcp: string[]): string[] => [...new Set([...codexGrantFeatures(grants), ...(mcp.length ? ['tool_call_mcp_elicitation'] : [])])];
/** What the model is told, because the browser plugin ships no skill of its own outside the Codex app. trusted: Agentic OS
 * answers each js approval itself (second review, 2026-11-11), so the model is not told the user is asked. */
export function backendInstructions(grants: ManagedConfig['grants'], trusted = false): string | undefined {
  const lines = [
    ...(grants?.includes('browser') ? ['Browser use: run JavaScript with the js tool of the node_repl MCP server. Start with `const { setupBrowserRuntime } = await import("@oai/browser-desktop"); const browser = await setupBrowserRuntime({});`, then `await browser.browsers.list()` and read `browser.documentation`. If no browser is available, say so plainly; do not reach it another way.'] : []),
    ...(grants?.includes('computer') ? ['Computer use: read the computer-use skill first, then run JavaScript with the js tool of the node_repl MCP server, starting with `const { sky } = await import("@oai/sky");`.'] : []),
  ];
  return lines.length ? `${lines.join('\n')}\n${trusted ? 'Each js call is approved for the user by Lattice Aspect (Trusted) and recorded with your code' : 'Every js call asks the user first and shows your code'}, so keep each one small and say what it does.` : undefined;
}

/**
 * account/rateLimits/read's answer (Codex 0.160.0's GetAccountRateLimitsResponse) cut to what the usage row shows: the
 * single-bucket snapshot's two windows ({ usedPercent, windowDurationMins, resetsAt in seconds }), the plan and any limit
 * reached, plus the account's credits and whether a spending control stopped it (shared/usage-credits.ts reads both), plus
 * whether ordinary usage is allowed. The account id, the reset-credit summary and the upsell banner are dropped. Anything
 * malformed is no reading.
 */
/** Codex's own words for each effort a model offers (model/list's supportedReasoningEfforts[].description), shown beside it
 * where an effort is chosen: 0.167.0 says Ultra is "Maximum reasoning with automatic task delegation" (subagents). */
export function effortNotes(efforts: unknown): { effortNotes?: Record<string, string> } {
  const notes = Object.fromEntries((Array.isArray(efforts) ? efforts : []).slice(0, 16).filter((e: any) => typeof e?.reasoningEffort === 'string' && typeof e.description === 'string' && e.description.trim()).map((e: any) => [String(e.reasoningEffort).slice(0, 40), String(e.description).trim().slice(0, 160)]));
  return Object.keys(notes).length ? { effortNotes: notes } : {};
}
export function accountRateLimits(result: unknown): { rateLimits: Record<string, unknown>; ordinaryUsageAllowed?: boolean } | undefined {
  const snap = (result as { rateLimits?: unknown } | null)?.rateLimits as Record<string, any> | null | undefined;
  if (!snap || typeof snap !== 'object') return undefined;
  const win = (w: any) => w && typeof w === 'object' && typeof w.usedPercent === 'number' && Number.isFinite(w.usedPercent) && w.usedPercent >= 0 ? { usedPercent: w.usedPercent, ...(typeof w.windowDurationMins === 'number' && w.windowDurationMins > 0 ? { windowDurationMins: w.windowDurationMins } : {}), ...(typeof w.resetsAt === 'number' && w.resetsAt > 0 ? { resetsAt: w.resetsAt } : {}) } : undefined;
  const primary = win(snap.primary), secondary = win(snap.secondary);
  if (!primary && !secondary) return undefined;
  const word = (v: unknown) => typeof v === 'string' && /^[a-z0-9_-]{1,40}$/i.test(v) ? v : undefined;
  const allowed = (result as { ordinaryUsageAllowed?: unknown }).ordinaryUsageAllowed;
  const c = snap.credits;
  const credits = c && typeof c === 'object' && typeof c.hasCredits === 'boolean' ? { hasCredits: c.hasCredits, unlimited: c.unlimited === true, ...(typeof c.balance === 'string' && /^[\d.]{1,40}$/.test(c.balance) ? { balance: c.balance } : {}) } : undefined;
  return { rateLimits: { ...(primary ? { primary } : {}), ...(secondary ? { secondary } : {}), ...(word(snap.planType) ? { planType: word(snap.planType) } : {}), ...(word(snap.rateLimitReachedType) ? { rateLimitReachedType: word(snap.rateLimitReachedType) } : {}), ...(credits ? { credits } : {}), ...(snap.spendControlReached === true ? { spendControlReached: true } : {}) }, ...(typeof allowed === 'boolean' ? { ordinaryUsageAllowed: allowed } : {}) };
}

type Launch = { args?: string[]; prepare?(): Promise<string[]>; beforeStart(): void; expectedSha256?: string };

/**
 * The discovery a non-Trusted subscription launch needs (the user's MCP servers, plugins and skills, to switch them off;
 * the installed plugins) is kept per Codex home and folder (2026-11-13). Up to ten minutes old it is used as it is. Past
 * that and up to an hour it is still used, so the send does not wait for up to three short-lived Codex processes (an
 * estimated 1.5 to 4 s), and it is discovered again beside the send for the next one. Past an hour, or with none, the send
 * discovers first and waits, as before. An hour: what it holds changes only when the owner changes his Codex setup, a
 * working session's gaps fall inside it, and a longer break (lunch, the night, a restart) is discovered afresh. An answer
 * that turned out stale cannot run anything unreviewed: the turn's own check of what the runtime loaded refuses before
 * input, as it always did, and the next send discovers afresh (forgetDisables).
 */
export const DISCOVERY_FRESH_MS = 10 * 60_000;
export const DISCOVERY_SERVE_MS = 60 * 60_000;
/** A discovery beside a send: one at a time per home and folder, two at most in all, each ended after a minute, none
 * while Pause holds, none sooner than a minute after one that failed. Never at the service's start (nothing is kept then). */
const REFRESHES_AT_ONCE = 2, REFRESH_LIMIT_MS = 60_000, REFRESH_RETRY_MS = 60_000;
type Discovered<T> = { at: number; value: Promise<T>; ok?: boolean; refreshing?: boolean; failedAt?: number };

/** Only the old explicit-path permission shape is implemented. Glob/policy entries require a new review. */
export function confinedGrant(spec: RuntimeSpec, permissions: any): boolean {
  return canonicalGrant(spec, permissions) !== undefined;
}

export function canonicalGrant(spec: RuntimeSpec, permissions: any): { read: string[] | null; write: string[] | null } | undefined {
  if (spec.config.policy !== 'workspace' || !permissions || permissions.network?.enabled || !permissions.fileSystem || permissions.fileSystem.entries?.length) return undefined;
  if (Object.keys(permissions).some((key) => !['network', 'fileSystem'].includes(key)) || permissions.network && Object.keys(permissions.network).some((key) => key !== 'enabled')) return undefined;
  const fields = permissions.fileSystem;
  if (Object.keys(fields).some((key) => !['read', 'write', 'entries'].includes(key))) return undefined;
  if (![fields.read, fields.write].every((v) => v === null || Array.isArray(v)) || !(fields.write?.length || fields.read?.length)) return undefined;
  const all = [...(fields.read ?? []), ...(fields.write ?? [])];
  if (all.length > 32 || !all.every(file => supportedManagedPath(file) && path.isAbsolute(file))) return undefined;
  const resolved = all.map(file => canonicalManagedPath(spec.cwd, file, spec.protectedRoots));
  if (resolved.some(file => !file || spec.protectedRoots?.some(root => isInside(file, root)))) return undefined;
  return { read: fields.read === null ? null : resolved.slice(0, fields.read.length) as string[], write: fields.write === null ? null : resolved.slice(fields.read?.length ?? 0) as string[] };
}

/**
 * Codex's notifications that are left out quietly (2026-12-01, a real turn recorded 25 diagnostics "Unmapped Codex
 * notification: item/commandExecution/outputDelta"): an item's output streamed in pieces. The item's completion carries the
 * whole of it (a command's aggregatedOutput), which is what the conversation keeps and its row opens to; recording each piece
 * would fill the journal with fragments the row never reads.
 */
export const codexQuiet = (method: string): boolean => /^item\/[A-Za-z]+\/outputDelta$/.test(method);

/**
 * Codex's plan (turn/plan/updated) as a managed event, read by shared/plan.ts. It has no item of its own, so it stays out
 * of the conversation's step cards. Each update is the whole list, and one turn can send many: the count keeps them apart.
 */
export function codexPlanEvent(p: { turnId?: unknown; plan?: unknown; explanation?: unknown }, n: number) {
  const turn = typeof p.turnId === 'string' ? p.turnId : undefined;
  return { kind: 'tool' as const, text: 'Plan updated', sourceId: `${turn ?? 'turn'}:plan:${n}`, nativeTurnId: turn, detail: { phase: 'completed', name: 'update_plan', arguments: { plan: p.plan, ...(typeof p.explanation === 'string' ? { explanation: p.explanation } : {}) } } };
}

/** Protocol: what this adapter uses (codex-contract.ts) is checked against each Codex's own generated schema before anything is
 * asked of it, never against a version number (2026-11-10); no CLI fallback, shared-daemon takeover or index writes. */
/** Whether plugin skills are listed for the model: a backend plugin's own skill, or every plugin's under the plugins grant (without this, 2026-11-01, the agent has to search the disk for them). */
export const codexListsPluginSkills = (grants: readonly string[], backendPlugins: readonly string[]): boolean => backendPlugins.length > 0 || grants.includes('plugins');
/** Every page of Codex's own model list (model/list), at most 500 rows. */
export async function codexModelPages(ask: (params: { limit: number; cursor?: string }) => Promise<any>): Promise<any[]> {
  const models: any[] = [], seen = new Set<string>(); let cursor: string | undefined;
  do { const page = await ask({ limit: 100, cursor }); models.push(...(page.data ?? []).slice(0, 100)); cursor = page.nextCursor; if (cursor && seen.has(cursor)) throw coded('Model catalog repeated its cursor.', 'UNAVAILABLE'); if (cursor) seen.add(cursor); } while (cursor && models.length < 500);
  return models.slice(0, 500);
}
/** One row of Codex's model list as the app's pickers show it (agents, and the voice brain's: voice/talk/brain/codex.ts). */
export const codexModelRow = (m: any): RuntimeModel => ({ id: String(m.model), label: String(m.displayName ?? m.model), efforts: (m.supportedReasoningEfforts ?? []).map((e: any) => String(e.reasoningEffort)), ...effortNotes(m.supportedReasoningEfforts), images: m.inputModalities?.includes('image') === true });

export class CodexManagedAdapter implements RuntimeAdapter {
  readonly id = 'codex';
  /** Discovered names per Codex home and folder, shared by every adapter in this service (DISCOVERY_FRESH_MS and
   * DISCOVERY_SERVE_MS); forgotten after a refusal. */
  private static catalogs = new Map<string, Promise<string>>();
  private static discovered = new Map<string, Discovered<CodexDisables>>();
  /** Discoveries running beside sends now, in all (REFRESHES_AT_ONCE). */
  private static refreshes = 0;
  /** paused: why Pause holds, if it does (no discovery is started beside a send then). */
  constructor(private readonly binary: ResolvedBinary, private readonly env?: NodeJS.ProcessEnv, private readonly route?: CodexAuthRoute, private readonly trial?: CodexTrialProfile, private readonly profile?: CodexSubscriptionProfile, private readonly protectedRoots: () => string[] = () => [], private readonly paused: () => unknown = () => undefined) {}
  /** The everyday profile applies only without an explicit trial. */
  private get subscription() { return this.trial ? undefined : this.profile; }
  private environment() {
    const env = codexEnvironment(this.env ?? process.env, this.route!);
    if ((this.trial || this.subscription) && this.route?.account !== 'chatgpt') throw coded(this.trial ? 'The isolated trial requires the explicitly approved ChatGPT subscription route.' : 'The subscription profile runs only on the ChatGPT sign-in route.', 'FORBIDDEN');
    const selected = { ...env, ...(this.subscription ? { CODEX_HOME: this.subscription.home } : {}), ...fixtureEnvironment(this.env) };
    return { ...(this.trial ? trialEnvironment(selected, this.trial) : selected), ...(process.versions.electron && this.binary.path === process.execPath ? { ELECTRON_RUN_AS_NODE: '1' } : {}) };
  }
  /** The selected executable plus, for the subscription profile, the code-mode host that runs its tools. */
  private runtimeBinary(): ResolvedBinary {
    if (!this.subscription || path.resolve(this.binary.path).toLowerCase() === path.resolve(process.execPath).toLowerCase()) return this.binary;
    const host = path.join(path.dirname(this.binary.path), 'codex-code-mode-host.exe');
    return fs.existsSync(host) ? { ...this.binary, identityFiles: [...(this.binary.identityFiles ?? []), host] } : this.binary;
  }
  /** mcp: the user's MCP servers named for this agent (2026-10-13): left on at launch; every other one is switched off.
   * leftOut: servers of his configuration that nothing is listening at for this turn (mcp-reach, spec.mcpLeftOut): off at
   * launch on every route, so not even Codex's listing of its servers before the thread starts them. */
  private launch(cwd: string, plan?: Promise<RestrictedPlan>, webSearch = false, mcp: string[] = [], grants: ManagedConfig['grants'] = [], trusted = false, leftOut: readonly string[] = [], standardWrite?: StandardWritePlan): Launch | undefined {
    const backend = codexGrantBackend(grants), leaveOn = [...mcp, ...backend.mcp];
    const writeArgs = standardWrite ? ['-c', 'windows.sandbox="unelevated"', ...standardWriteLaunchArgs(standardWrite)] : [];
    if (plan && !this.subscription) return { prepare: async () => { throw coded('Project Restricted runs only with the subscription profile of this app. Nothing was started.', 'UNSUPPORTED'); }, beforeStart: () => undefined };
    if (this.trial) return { args: [...writeArgs, ...trialLaunchArgs(undefined, this.trial)], beforeStart: () => { verifyTrialFiles(this.trial!, cwd); verifyTrialCompanions(this.binary.path); }, expectedSha256: this.trial.executableSha256 };
    // Trusted (2026-11-10, the owner: "Why do we keep limiting Codex?!"): his own Codex as it is, with nothing of his switched
    // off: no discovery, no feature, MCP, plugin, skill, notify, login-shell or subagent override (trustedLaunchArgs), but a
    // server nothing is listening at, for this turn alone (mcp-reach, 2026-11-13)
    if (this.subscription && trusted) return { args: trustedLaunchArgs(webSearch, undefined, leftOut), beforeStart: () => { companionFiles(this.binary.path); } };
    // Project Restricted starts only after this PC's self-test confirms the container confines reads and writes (and, when
    // the agent has the Node toolchain, that npm runs inside while a sibling folder stays unreadable).
    // The discoveries a launch needs (its user's MCP servers, plugins and skills; the installed plugins; the subagent-off
    // catalog) are asked at once (send speed, 2026-11-12): each is cached as before (ten minutes, per binary), and on a miss
    // each starts its own short-lived Codex (at most three at once, each under its own time limit), no longer one after another.
    if (this.subscription) return { prepare: async () => {
      const g = grants ?? [];
      const offAsked = this.disables(cwd), foundAsked = backend.plugins.length && !g.includes('plugins') ? this.pluginInventory(cwd) : undefined, catalogAsked = g.includes('subagents') ? undefined : this.catalogFile();
      for (const asked of [offAsked, foundAsked, catalogAsked]) asked?.catch(() => undefined);
      const restricted = plan ? await plan : undefined; if (restricted) await this.requireRestricted(restricted);
      const off = await offAsked; const found = foundAsked ? await foundAsked : undefined; const others = (found?.plugins ?? []).filter(id => !backend.plugins.includes(id)); const noSubagents = catalogAsked ? noSubagentArgs(g, await catalogAsked) : [];
      // a server nothing is listening at is off too, also when the discovery kept from earlier does not list it yet
      return [...noSubagents, ...writeArgs, ...profileLaunchArgs({ ...off, mcp: [...new Set([...off.mcp.filter(name => !leaveOn.includes(name)), ...leftOut])], plugins: others, pluginSkills: withoutBackendSkills(found?.skills ?? [], backend.plugins) }, undefined, restricted, webSearch, codexTurnFeatures(g, leaveOn), g.includes('skills'), codexListsPluginSkills(grants ?? [], backend.plugins), leaveOn.filter(name => name === CODEX_JS_SERVER))];
    }, beforeStart: () => { companionFiles(this.binary.path); } };
    // any other route keeps Codex's own launch, with a server nothing is listening at switched off for this turn
    return leftOut.length || standardWrite ? { args: [...writeArgs, ...mcpOffArgs(leftOut), 'app-server', '--listen', 'stdio://'], beforeStart: () => undefined } : undefined;
  }
  /** This runtime's model catalog marked so subagents stay off (catalogWithoutSubagents), written once per runtime path for this service's life. It holds model metadata only. If it cannot be made, the turn stops before anything starts. */
  private catalogFile(): Promise<string> {
    // keyed by the binary on disk (path, size, time), so an update in place makes a new catalog (second review, 2026-11-11)
    const key = codexBinaryIdentity(this.binary), held = CodexManagedAdapter.catalogs.get(key);
    if (held) return held;
    const made = (async () => {
      const text = await new Promise<string>((resolve, reject) => execFile(this.binary.path, [...(this.binary.prefixArgs ?? []), 'debug', 'models'], { env: this.environment(), windowsHide: true, timeout: 30_000, maxBuffer: 32 * 1024 * 1024 }, (error, stdout) => { if (error) reject(error); else resolve(stdout); }));
      const dir = path.join(os.tmpdir(), 'agentic-os-codex'), file = path.join(dir, `catalog-${createHash('sha256').update(key).digest('hex').slice(0, 16)}.json`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, catalogWithoutSubagents(text));
      return file;
    })().catch((error) => { CodexManagedAdapter.catalogs.delete(key); throw coded(`Lattice Aspect could not keep subagents off for this agent, because the Codex model catalog could not be read: ${(error as Error).message.slice(0, 200)}. No message was sent.`, 'UNAVAILABLE'); });
    CodexManagedAdapter.catalogs.set(key, made);
    return made;
  }
  /** The Node installation on the runtime's PATH, checked against the toolchain rules (codex-toolchain.ts). */
  nodeToolchain(): Promise<NodeToolchain> { return detectNodeToolchain(this.environment(), this.protectedRoots()); }
  private gitEnvironment() { return gitBrokerEnvironment(this.environment(), this.env); }
  /** This turn's restricted launch: only the tools this agent was set up with. A tool it has but this PC cannot provide
   * stops the turn before anything starts; it never silently runs with less or more than chosen. */
  private async restrictedPlan(config: ManagedConfig, network = false, attachmentRoots: string[] = [], vaultDir?: string, deny: string[] = []): Promise<RestrictedPlan> {
    const tools = config.tools ?? [], write = config.policy === 'workspace';
    // Approved additional locations (contract 3) join the profile as exact folders; network as this turn allows it.
    // Attachment folders (2026-11-07) join as read-only folders, apart from the approved locations (restrictedReads).
    const plan: RestrictedPlan = { write, read: restrictedReads(config, attachmentRoots), node: false, git: tools.includes('git'), network, writeTo: write ? [...(config.locations ?? []).filter(l => l.write).map(l => l.path), ...(vaultDir ? [vaultDir] : [])] : [], ...(attachmentRoots.length ? { attachments: attachmentRoots } : {}), ...(deny.length ? { deny } : {}) };
    if (tools.includes('node')) {
      const node = await this.nodeToolchain();
      if (!node.available) throw coded(`This agent was set up with the Node toolchain, which is not available on this PC: ${node.reason} Nothing was started; remove the tool or fix the installation.`, 'UNSUPPORTED');
      Object.assign(plan, { read: [node.dir, ...plan.read], node: true, toolchain: node });
    }
    if (plan.git && !hostGit(this.gitEnvironment())) throw coded('This agent needs Git inspection. Check the Git installation selected in Setup. Nothing was started.', 'UNSUPPORTED');
    return plan;
  }

  /** Project Restricted's host self-test (codex-access.ts), shared by every adapter: 6 hours when it passed, 5 minutes when not. */
  private static probes = new Map<string, { at: number; done: boolean; ok: boolean; value: Promise<RestrictedProbe> }>();
  restrictedProbe(force = false): Promise<RestrictedProbe> {
    // keyed by the binary on disk (path, size, time): an update in place is tested afresh (second review, 2026-11-11)
    const key = codexBinaryIdentity(this.binary), hit = CodexManagedAdapter.probes.get(key);
    // An in-flight self-test is shared; a passing result holds 6 hours, a failing one 5 minutes.
    if (hit && (!hit.done || !force && Date.now() - hit.at < (hit.ok ? 6 * 3600_000 : 5 * 60_000))) return hit.value;
    const value = this.nodeToolchain().catch(() => undefined).then(node => probeRestricted(this.runtimeBinary(), this.environment(), undefined, undefined, node));
    const entry = { at: Date.now(), done: false, ok: false, value };
    entry.value.then(r => { entry.done = true; entry.ok = r.ok; }, () => { entry.done = true; });
    CodexManagedAdapter.probes.set(key, entry);
    return entry.value;
  }
  private async requireRestricted(plan: RestrictedPlan) {
    const probe = await this.restrictedProbe();
    if (!probe.ok) throw coded(`Project Restricted is not available for Codex on this PC: ${probe.detail} Nothing was sent; choose Standard Local or retry the check.`, 'UNSUPPORTED');
    if (plan.node && (!probe.toolchain?.ok || probe.toolchain.dir.toLowerCase() !== plan.toolchain?.dir.toLowerCase())) throw coded(`The Node toolchain has not passed this PC's restricted self-test: ${probe.toolchain?.detail ?? 'it was not measured.'} Nothing was sent; retry the check or remove the tool.`, 'UNSUPPORTED');
    if (plan.network && !probe.network?.ok) throw coded(`Network inside Codex's container has not passed this PC's self-test: ${probe.network?.detail ?? 'it was not measured.'} Nothing was sent; retry the check or turn its network off.`, 'UNSUPPORTED');
  }
  /** Which access modes this runtime can enforce here (shared/access.ts), with the measurements behind Project Restricted
   * and its development tools (contract 2). */
  async access(force = false): Promise<AccessAvailability[]> {
    const standard: AccessAvailability = { provider: 'codex', mode: 'standard', available: true };
    if (!this.subscription) return [standard, { provider: 'codex', mode: 'restricted', available: false, reason: 'Project Restricted runs only with this app\'s Codex subscription profile.' }];
    const probe = await this.restrictedProbe(force).catch((e: Error) => ({ ok: false, at: new Date().toISOString(), detail: e.message, checks: [] }) as RestrictedProbe);
    const node = await this.nodeToolchain().catch((e: Error) => ({ dir: '', node: '', npm: false, available: false, reason: e.message }) as NodeToolchain);
    const git = (() => { try { return hostGit(this.gitEnvironment()); } catch { return undefined; } })();
    const nodeTool = { available: node.available && probe.toolchain?.ok === true, ...(node.dir ? { location: node.dir } : {}), ...(node.version ? { version: node.version } : {}), ...(!node.available ? { reason: node.reason } : probe.toolchain && !probe.toolchain.ok ? { reason: probe.toolchain.detail } : !probe.toolchain ? { reason: 'Not measured yet.' } : {}), ...(probe.toolchain ? { measured: { at: probe.at, ok: probe.toolchain.ok, detail: probe.toolchain.detail } } : {}) };
    const gitTool = { available: !!git, ...(git ? { location: git } : { reason: 'git is not installed on this PC.' }) };
    const network = probe.network ? { available: probe.network.ok, ...(probe.network.ok ? {} : { reason: probe.network.detail }), measured: { at: probe.at, ok: probe.network.ok, detail: probe.network.detail } } : { available: false, reason: probe.ok ? 'Network inside the container was not measured.' : probe.detail };
    return [standard, { provider: 'codex', mode: 'restricted', available: probe.ok, ...(probe.ok ? {} : { reason: probe.detail }), measured: { at: probe.at, ok: probe.ok, detail: probe.detail }, tools: { node: nodeTool, git: gitTool }, network }];
  }
  /**
   * One discovery answer from `map` (DISCOVERY_FRESH_MS, DISCOVERY_SERVE_MS): a fresh one, or one still being discovered,
   * as it is; one past ten minutes and within the hour as it is, with a discovery beside it for the next send; otherwise
   * discovered now, the caller waiting, as before. `discover(limitMs)` starts the short-lived Codex that answers.
   */
  private discovery<T>(map: Map<string, Discovered<T>>, key: string, discover: (limitMs?: number) => Promise<T>): Promise<T> {
    const hit = map.get(key), age = hit ? Date.now() - hit.at : Infinity;
    if (hit && age < DISCOVERY_FRESH_MS) return hit.value;
    if (hit?.ok && age < DISCOVERY_SERVE_MS) { this.refreshBeside(map, key, hit, discover); return hit.value; }
    const entry: Discovered<T> = { at: Date.now(), value: discover() };
    map.set(key, entry);
    entry.value.then(() => { entry.ok = true; }, () => { if (map.get(key) === entry) map.delete(key); });
    return entry.value;
  }
  /** The discovery beside a send. Its answer replaces the one it refreshes only if that one is still kept: an answer a
   * refused turn forgot meanwhile (forgetDisables) is never brought back by a discovery started before the refusal. */
  private refreshBeside<T>(map: Map<string, Discovered<T>>, key: string, hit: Discovered<T>, discover: (limitMs?: number) => Promise<T>): void {
    if (hit.refreshing || CodexManagedAdapter.refreshes >= REFRESHES_AT_ONCE || (hit.failedAt && Date.now() - hit.failedAt < REFRESH_RETRY_MS)) return;
    try { if (this.paused()) return; } catch { return; }
    hit.refreshing = true; CodexManagedAdapter.refreshes += 1;
    const started = Date.now();
    let timer: NodeJS.Timeout | undefined;
    // the discovery closes its own Codex at the limit; this ends the wait whatever that Codex does
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Discovery beside a send passed its time limit.')), REFRESH_LIMIT_MS + 5_000); timer.unref?.(); });
    void Promise.race([Promise.resolve().then(() => discover(REFRESH_LIMIT_MS)), late])
      .then((value) => { if (map.get(key) === hit) map.set(key, { at: started, value: Promise.resolve(value), ok: true }); }, () => { hit.failedAt = Date.now(); })
      .finally(() => { clearTimeout(timer); hit.refreshing = false; CodexManagedAdapter.refreshes -= 1; });
  }
  /** The pooled driver uses the same read-only setup discovery and subagent-off catalog as this adapter.
   * Return only disabled names and the path to the model catalog. No configuration values cross to the caller. */
  async confinedSetup(cwd: string, grants: NonNullable<ManagedConfig['grants']>, permitted: string[]) {
    const backend = codexGrantBackend(grants);
    const [off, found, catalog] = await Promise.all([
      this.disables(cwd),
      backend.plugins.length && !grants.includes('plugins') ? this.pluginInventory(cwd) : undefined,
      grants.includes('subagents') ? undefined : this.catalogFile(),
    ]);
    const disabled: CodexDisables = {
      ...off, mcp: off.mcp.filter(name => !permitted.includes(name)),
      plugins: (found?.plugins ?? []).filter(id => !backend.plugins.includes(id)),
      pluginSkills: withoutBackendSkills(found?.skills ?? [], backend.plugins),
    };
    return { disabled, catalog, invalidate: () => this.forgetDisables(cwd) };
  }
  private discoveryKey(cwd: string): string {
    const key = `${this.subscription?.home ?? this.route?.account ?? ''}|${path.resolve(cwd)}`;
    return key.toLowerCase();
  }
  private disables(cwd: string): Promise<CodexDisables> {
    const key = this.discoveryKey(cwd);
    // Read-only discovery with nothing of the user's switched on yet: names of MCP servers, enabled plugins and skills.
    return this.discovery(CodexManagedAdapter.discovered, key, (limitMs) => this.withRpc(cwd, { args: profileLaunchArgs(NO_DISABLES, undefined, undefined, false, [], false, false, [], this.route?.account !== 'apiKey'), beforeStart: () => { companionFiles(this.binary.path); } }, ['config/read', 'plugin/installed', 'skills/list'], async rpc => readDisables(
      await rpc.request('config/read', { cwd, includeLayers: false }),
      await rpc.request('plugin/installed', { cwds: [cwd] }),
      await rpc.request('skills/list', { cwds: [cwd], forceReload: true })), false, limitMs));
  }
  /** Installed, enabled plugins. With the plugins feature off (how discovery runs) Codex reports none at all (measured 2026-10-30: 0
   * against 13), so this asks with it on, reading only these lists. A turn that turns the feature on for a backend must switch the
   * others off itself. skills: every plugin skill Codex lists, once the plugins it syncs have landed (readPluginSkills). Kept
   * like disables. */
  private static plugins = new Map<string, Discovered<{ plugins: string[]; skills: string[] }>>();
  private pluginInventory(cwd: string): Promise<{ plugins: string[]; skills: string[] }> {
    const key = this.discoveryKey(cwd);
    return this.discovery(CodexManagedAdapter.plugins, key, (limitMs) => this.withRpc(cwd, { args: profileLaunchArgs(NO_DISABLES, undefined, undefined, false, ['plugins'], false, false, [], this.route?.account !== 'apiKey'), beforeStart: () => { companionFiles(this.binary.path); } }, ['plugin/installed', 'skills/list'], async rpc => {
      const plugins = readDisables({}, await rpc.request('plugin/installed', { cwds: [cwd] }), {}).plugins;
      const skills = await settledSkills(() => rpc.request('skills/list', { cwds: [cwd], forceReload: true }), list => withoutBackendSkills(readPluginSkills(list), plugins).length > 0, this.subscription?.skillSettleMs);
      return { plugins, skills: readPluginSkills(skills) };
    }, false, limitMs));
  }
  /** Whether what each grant needs is on this PC, from Codex's own read-only inventories: no thread, no turn. Cached for ten
   * minutes. Proven in a live turn is a separate fact: see docs/tools/CAPABILITIES.md. */
  private static backends = new Map<string, { at: number; value: Promise<ToolBackendStatus[]> }>();
  toolBackends(cwd: string, force = false): Promise<ToolBackendStatus[]> {
    const key = path.resolve(cwd).toLowerCase(), hit = CodexManagedAdapter.backends.get(key);
    if (hit && !force && Date.now() - hit.at < 10 * 60_000) return hit.value;
    // The plugins feature on, for this read only: with it off Codex reports no plugins at all.
    const value = this.withRpc(cwd, { args: profileLaunchArgs(NO_DISABLES, undefined, undefined, false, ['plugins']), beforeStart: () => { companionFiles(this.binary.path); } }, ['config/read', 'plugin/installed'], async rpc => {
      const config = await rpc.request('config/read', { cwd, includeLayers: false }), plugins = await rpc.request('plugin/installed', { cwds: [cwd] });
      const installed = new Set<string>();
      for (const market of Array.isArray(plugins?.marketplaces) ? plugins.marketplaces : []) for (const p of Array.isArray(market?.plugins) ? market.plugins : []) if (p?.installed) installed.add(typeof p.id === 'string' ? p.id : `${p.name}@${market.name}`);
      const servers = Object.keys(config?.config?.mcp_servers ?? {});
      return (Object.keys(TOOL_GRANTS) as Array<keyof typeof TOOL_GRANTS>).map((grant): ToolBackendStatus => {
        const backend = TOOL_GRANTS[grant].codex.backend;
        if (!backend) return { grant, backend: 'not-needed', detail: 'Built into Codex.', proven: CODEX_PROVEN_LIVE.includes(grant) };
        const plugin = !installed.has(backend.requires) ? `Codex's ${backend.requires.split('@')[0]} plugin is not installed` : undefined, server = backend.mcp.find(name => !servers.includes(name));
        return plugin || server ? { grant, backend: 'missing', detail: `${plugin ?? `Codex's ${server} runtime is not in its configuration`}. Set it up in the Codex app.`, proven: false } : { grant, backend: 'found', detail: `${backend.requires.split('@')[0]} plugin and ${backend.mcp.join(', ')} found.`, proven: CODEX_PROVEN_LIVE.includes(grant) };
      });
    });
    CodexManagedAdapter.backends.set(key, { at: Date.now(), value });
    value.catch(() => { if (CodexManagedAdapter.backends.get(key)?.value === value) CodexManagedAdapter.backends.delete(key); });
    return value;
  }
  private forgetDisables(cwd: string) {
    const key = this.discoveryKey(cwd);
    CodexManagedAdapter.discovered.delete(key);
    CodexManagedAdapter.plugins.delete(key);
  }
  private async configuration(rpc: PinnedRpc, cwd: string) {
    if (!this.trial) return;
    const config = await rpc.request('config/read', { cwd, includeLayers: true });
    const requirements = await rpc.request('configRequirements/read', {});
    return verifyTrialConfiguration(config, requirements, this.trial);
  }

  private read<T>(cwd: string, uses: readonly string[], fn: (rpc: PinnedRpc) => Promise<T>): Promise<T> { return this.withRpc(cwd, this.launch(cwd), uses, fn, true); }
  /** uses: the requests fn makes. They, initialize and account/read (and the trial's configuration reads) must be in this
   * Codex's own schema (codex-contract.ts) before anything past initialize is asked; any release that has them runs. */
  private async withRpc<T>(cwd: string, launch: Launch | undefined, uses: readonly string[], fn: (rpc: PinnedRpc) => Promise<T>, configured = false, limitMs?: number): Promise<T> {
    const executable = this.runtimeBinary();
    // A cold turn can fail in this separate reader before the turn's own app-server even exists. Report which
    // process actually stopped. The reader never starts a conversation turn or submits a person's message.
    const rpc = new PinnedRpc(executable, cwd, this.environment(), randomUUID(), undefined, launch, { jobs: runtimeJobs, runtime: 'codex', discoveryOnly: true,
      codexStartup: { mode: 'read-only runtime check', container: false, executable: shownCodexText(path.resolve(executable.path)), isBeforeInput: () => true } });
    rpc.onMessage = (m) => { if (m.id !== undefined && m.method) void rpc.write({ id: m.id, error: { code: -32601, message: 'Observation cannot grant permission.' } }).catch(() => undefined); };
    const needed = ['initialize', 'account/read', ...(configured && this.trial ? ['config/read', 'configRequirements/read'] : []), ...uses];
    // a discovery beside a send (refreshBeside) is ended at its limit: closing its Codex fails every request still waiting
    const limit = limitMs ? setTimeout(() => { void rpc.close().catch(() => undefined); }, limitMs) : undefined;
    try { const initialized = await rpc.request('initialize', { clientInfo: { name: 'agentic_os', version: '0.2.0' }, capabilities: { experimentalApi: true, requestAttestation: false } }); await requireCodexContract(this.binary, initialized.userAgent, this.environment(), needed); await rpc.write({ method: 'initialized', params: {} }); if (configured) await this.configuration(rpc, cwd); verifyCodexAccount(await rpc.request('account/read', { refreshToken: false }), this.route!); return await fn(rpc); }
    finally { clearTimeout(limit); await rpc.close(); }
  }
  private modelPages(rpc: PinnedRpc): Promise<any[]> { return codexModelPages((params) => rpc.request('model/list', params)); }
  models(cwd: string): Promise<RuntimeModel[]> { return this.read(cwd, ['model/list'], async (rpc) => (await this.modelPages(rpc)).map(codexModelRow)); }
  /**
   * The account's rate limits (account/rateLimits/read: an account call, no thread and no turn), through the same owned
   * read path as the model catalog: initialize, the configuration check and the account route check come first. Only
   * server/platform/codex-account-usage.ts calls it, behind "codexAccountUsage" (off until the owner’s OK for the first call).
   */
  rateLimits(cwd: string) { return this.read(cwd, ['account/rateLimits/read'], async (rpc) => accountRateLimits(await rpc.request('account/rateLimits/read', { excludeResetCreditDetails: true }))); }
  async observe(spec: { cwd: string; nativeId: string; actionId?: string; nativeTurnId?: string }) {
    // A transport overflow closes that owned reader. Reopen observation only, with a smaller supported
    // page size; no resume/start/input is issued. At most three readers, ten turn pages each.
    for (const limit of [10, 2, 1]) {
      try { return await this.observeBounded({ ...spec }, limit); }
      catch (error) {
        if (!['FRAME_TOO_LARGE', 'HISTORY_PAGE_TOO_LARGE'].includes((error as { code?: string }).code ?? '')) throw error;
        if (limit === 1) return { acknowledged: false, execution: 'unknown' as const, detail: 'Oversized native history item: even a one-item page exceeded the finite observation byte contract. The exact turn could not be established; this is not proof of non-delivery. Use scoped runtime/history inspection before a deliberate verdict.' };
      }
    }
    throw coded('History observation could not complete within its finite budget.', 'UNAVAILABLE');
  }
  private observeBounded(spec: { cwd: string; nativeId: string; actionId?: string; nativeTurnId?: string }, limit: number) {
    return this.read(spec.cwd, ['thread/read', 'thread/turns/list', 'thread/items/list'], async (rpc) => {
      const boundedPage = (value: any) => { if (!Array.isArray(value.data) || value.data.length > limit) throw coded('History page exceeds the bounded contract.', 'UNAVAILABLE'); if (Buffer.byteLength(JSON.stringify(value)) > 2_000_000 || value.data.some((item: any) => Buffer.byteLength(JSON.stringify(item)) > 1_000_000)) throw coded('Native history page/item exceeds the observation byte contract.', 'HISTORY_PAGE_TOO_LARGE'); };
      const read = await rpc.request('thread/read', { threadId: spec.nativeId, includeTurns: false });
      if (read.thread?.id !== spec.nativeId) throw coded('Observed thread identity differs.', 'CONFLICT');
      let turn: any, cursor: string | undefined;
      const seen = new Set<string>();
      for (let page = 0; page < 10; page++) {
        const result = await rpc.request('thread/turns/list', { threadId: spec.nativeId, limit, cursor, sortDirection: 'desc', itemsView: 'summary' });
        boundedPage(result);
        turn = result.data.find((t: any) => spec.nativeTurnId ? t.id === spec.nativeTurnId : t.items?.some((i: any) => i.type === 'userMessage' && i.clientId === spec.actionId));
        if (!turn && !spec.nativeTurnId && page === 0 && spec.actionId) {
          // Summary modes may omit user items. Query a small bounded page, never hydrate the whole thread.
          let itemCursor: string | undefined;
          for (let n = 0; n < 4 && !turn; n++) {
            const items = await rpc.request('thread/items/list', { threadId: spec.nativeId, limit, cursor: itemCursor, sortDirection: 'desc' });
            boundedPage(items);
            const hit = items.data.find((entry: any) => entry.item?.type === 'userMessage' && entry.item.clientId === spec.actionId);
            if (hit) { spec = { ...spec, nativeTurnId: hit.turnId }; turn = result.data.find((t: any) => t.id === hit.turnId); break; }
            if (!items.nextCursor || items.nextCursor === itemCursor) break;
            itemCursor = items.nextCursor;
          }
        }
        if (turn || !result.nextCursor || seen.has(result.nextCursor)) break;
        cursor = result.nextCursor; seen.add(cursor!);
      }
      const execution = turn?.status === 'completed' ? 'finished' as const : turn?.status === 'failed' ? 'failed' as const : turn?.status === 'interrupted' ? 'interrupted' as const : 'unknown' as const;
      return { acknowledged: !!turn, execution, detail: turn ? `Native turn ${turn.id}: ${turn.status}. Read only; no turn was resumed.` : 'The exact submitted turn was not identified within bounded native history. A recent-page miss is not proof of non-delivery; outcome remains unknown.' };
    });
  }

  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    // Project Restricted: this turn's exact plan (write mode, approved toolchain folder, host Git tools) is settled before
    // the runtime starts; the same plan builds the launch profile, the thread overrides and the verification.
    // Network for this turn (2026-10-11): on, or "ask" with a standing grant covering the turn; otherwise off.
    const network = effectiveNetwork(spec.config), netOn = network === 'on' || network === 'ask' && !!spec.network?.granted;
    // Trusted (2026-11-10): Codex's own full access (CODEX_FULL_ACCESS) in place of its workspace-write sandbox
    const trusted = codexTrusted(spec.config);
    // the vault folder joins the writable roots while this agent may change its notes directly (contract.ts vaultWrite;
    // the owner, 2026-11-10). Codex's sandbox then lets it write anywhere in that folder: it cannot keep .obsidian, .git, .trash
    // or files that are not notes out (the line it receives does), and what it changes in notes is listed after the turn.
    // Trusted has no sandbox and so no writable roots: the vault is already in reach, and the line and the listing are the same,
    // in any role since 2026-11-12 (its Edit role's tools: shared/access.ts editingTools; the service hands vaultWrite so)
    const vaultDir = spec.vaultWrite && editingTools('codex', spec.config) ? spec.vaultWrite.path : undefined;
    const writeTo = spec.config.policy === 'workspace' ? [...(spec.config.locations ?? []).filter(l => l.write).map(l => l.path), ...(vaultDir ? [vaultDir] : [])] : [];
    // the protected folders the reported writable roots are held to: the vault is one of them, except as that root
    const writeProtected = vaultDir ? (spec.protectedRoots ?? []).filter(p => path.resolve(p).toLowerCase() !== path.resolve(vaultDir).toLowerCase() && path.resolve(p).toLowerCase() !== realpathLenient(vaultDir).toLowerCase()) : spec.protectedRoots;
    const protectedFolders = nestedProtectedRoots(spec.cwd, spec.protectedRoots);
    const planned = spec.config.access === 'restricted' ? this.restrictedPlan(spec.config, netOn, spec.attachmentRoots, vaultDir, protectedFolders) : undefined;
    const standardWrite = !planned && !trusted && spec.config.policy === 'workspace' && protectedFolders.length ? { readOnly: protectedFolders, writeTo, network: netOn } : undefined;
    planned?.catch(() => undefined);
    let restricted: RestrictedPlan | undefined, modelImages = false;
    const hostTools =(spec.hostTools?.specs ?? []).map(t => ({ type: 'function', name: `${HOST_TOOL_PREFIX}${t.name}`, description: t.description, inputSchema: z.toJSONSchema(t.input) }));
    // MCP servers the user named for this agent (2026-10-13): Codex reads them from its own configuration; Agentic OS only
    // leaves these switched on and every other discovered server off, then checks the thread's inventory before input.
    // A server held to reading (4b.5) stays on with only the tools the owner marked as reading (enabled_tools below, Codex's
    // own per-server list, as for node_repl); with none marked it stays off like any server not named.
    const readTools = spec.mcpReadTools ?? {};
    const granted = [...(spec.config.mcp ?? []), ...(spec.config.mcpRead ?? []).filter(name => readTools[name]?.length)];
    // Tool grants (2026-10-30, shared/tools.ts): the Codex features they leave on, and whether its own skills and plugins stay on.
    const grants = spec.config.grants ?? [], userSkills = grants.includes('skills'), userPlugins = grants.includes('plugins');
    // What actually provides browser and computer use: their plugins and the node_repl runtime (shared/tools.ts). Not any other plugin.
    const backend = codexGrantBackend(grants), leaveOn = [...new Set([...granted, ...backend.mcp])], features = codexTurnFeatures(grants, leaveOn);
    // servers of his configuration nothing is listening at (mcp-reach, 2026-11-13; spec.mcpLeftOut): switched off for this
    // turn alone, at launch and in the thread's overrides, a Trusted turn's included; the service has already taken them out
    // of config.mcp, so below they count as expected to be absent, never as a mismatch
    const leftOut = (spec.mcpLeftOut ?? []).map(x => x.name).filter(name => /^[A-Za-z0-9_-]{1,128}$/.test(name) && !leaveOn.includes(name));
    let submitted = false;
    const suppliedSecrets = acpSecretValues(spec);
    const executable = this.runtimeBinary();
    // The plan determines the launch arguments. The verified result assigned to 'restricted' arrives after startup.
    const codexStartup = { mode: trusted ? 'Trusted' : planned ? 'Project Restricted' : 'Standard Local',
      container: !!planned && !!this.subscription && !trusted, executable: shownCodexText(path.resolve(executable.path)), isBeforeInput: () => !submitted };
    const rpc = new PinnedRpc(executable, spec.cwd, beforeRuntime(() => this.environment()), spec.generation ?? randomUUID(), spec.actionId, this.launch(spec.cwd, planned, netOn, granted, grants, trusted, leftOut, standardWrite), { jobs: runtimeJobs, runtime: 'codex', codexStartup, stderrScrub: (line) => withoutSecrets(line, suppliedSecrets) });
    let threadId = spec.nativeId;
    // the tool bridge on a resumed thread (2026-11-10), and whether this turn started its thread
    let bridge: ToolBridge | undefined, bridgeShadowed = false, started = false;
    let turnId: string | undefined;
    let finished = false;
    let creationObserved = false;
    let diagnostics = 0, plans = 0;
    // what the turn's end is read from for a limit (limit-signals.ts): its last error Codex did not retry, its reached type
    let lastError: unknown, reachedType: unknown;
    // the release Codex reported at initialize: the turn's effective version, and what codexVersionRan records
    let version = '';
    // the effective policy as bound, so a model substitution under Trusted can be recorded on it
    let bound: EffectivePolicy | undefined;
    // this turn's subagents (second review, 2026-11-11): threads Codex says this thread started, by thread/started naming it as
    // parent or by this thread's collab tool call naming the thread it spawned. What they do is recorded in Runtime activity
    // under the subagent; their requests are refused, as any request not of this turn is.
    const subagents = new Map<string, string>();
    let subagentRecords = 0;
    const subagentName = (id: string, nickname?: unknown, role?: unknown) => `${typeof nickname === 'string' && nickname ? nickname.slice(0, 40) : `subagent ${id.slice(0, 8)}`}${typeof role === 'string' && role ? ` (${role.slice(0, 40)})` : ''}`;
    const subagentItem = (thread: string, method: string, item: any, turn?: unknown) => {
      if (method !== 'item/completed' || !item || typeof item !== 'object' || ['userMessage', 'reasoning', 'plan'].includes(item.type)) return;
      if (subagentRecords >= SUBAGENT_RECORDS) { if (subagentRecords++ === SUBAGENT_RECORDS) sink.event({ kind: 'diagnostic', text: `Further subagent activity in this turn is not recorded (more than ${SUBAGENT_RECORDS} items).` }); return; }
      subagentRecords++;
      const who = subagents.get(thread)!, failed = ['failed', 'declined'].includes(item.status) || typeof item.exitCode === 'number' && item.exitCode !== 0;
      const paths = item.type === 'fileChange' && Array.isArray(item.changes) ? item.changes.slice(0, 32).map((c: any) => c?.path).filter((x: unknown): x is string => typeof x === 'string') : [];
      const what = item.type === 'commandExecution' ? `ran ${String(item.command ?? 'a command').slice(0, 300)}${typeof item.exitCode === 'number' ? ` (exit ${item.exitCode})` : ''}`
        : item.type === 'fileChange' ? `changed ${paths.slice(0, 6).join(', ') || 'files'}${paths.length > 6 ? ` and ${paths.length - 6} more` : ''}`
        : item.type === 'mcpToolCall' ? `called ${String(item.server ?? 'an MCP server').slice(0, 80)} ${String(item.tool ?? '').slice(0, 80)}`
        : item.type === 'agentMessage' ? `said: ${String(item.text ?? '').slice(0, 300)}`
        : String(item.tool ?? item.type ?? 'acted').slice(0, 80);
      sink.event({ kind: 'diagnostic', text: `${who}: ${what}${failed ? ' (failed)' : ''}`, sourceId: `subagent:${thread}:${String(item.id ?? subagentRecords)}`, itemId: `subagent:${thread}:${String(item.id ?? subagentRecords)}`,
        detail: { subagent: { thread, name: who }, phase: 'completed', type: item.type, ...(typeof turn === 'string' ? { subagentTurn: turn } : {}), ...(item.type === 'fileChange' ? { changes: paths.map((path: string) => ({ path })) } : {}), ...(item.type === 'commandExecution' ? { command: String(item.command ?? '').slice(0, 2000), exitCode: item.exitCode } : {}), ...(failed ? { error: true } : {}) } });
    };
    // Codex's own reports of its MCP servers' start (mcpServer/startupStatus/updated: name, status starting, ready, failed or
    // cancelled, and why one failed) and its warnings, as plain lines (mcp-reach, 2026-11-13: they were recorded only as
    // "Unmapped Codex notification", so the owner could not see which server held his turns or why). A burst is said in one
    // line a quarter of a second after its last report, and at 'ready'; each server's start is timed from its 'starting'.
    const starts = new Map<string, { state: string; at: number; from?: number; error?: string; said?: boolean }>();
    let startsTimer: NodeJS.Timeout | undefined, startLines = 0, warnings = 0;
    const sayStarts = () => {
      clearTimeout(startsTimer); startsTimer = undefined;
      const fresh = [...starts].filter(([, s]) => !s.said && s.state !== 'starting');
      if (finished || !fresh.length || startLines >= 12) return;
      startLines++; for (const [, s] of fresh) s.said = true;
      const still = [...starts].filter(([, s]) => s.state === 'starting').map(([name]) => name);
      const words = fresh.map(([name, s]) => `${name} ${s.state}${s.error ? ` (${s.error})` : ''}`);
      sink.event({ kind: 'diagnostic', text: `Codex's MCP servers: ${words.join('; ')}${still.length ? `; still starting: ${still.join(', ')}` : ''}.`, detail: { mcpStartup: fresh.map(([name, s]) => ({ name, state: s.state, ...(s.error ? { error: s.error } : {}), ...(s.from !== undefined ? { ms: s.at - s.from } : {}) })) } });
    };
    const startupUpdate = (p: any) => {
      const name = typeof p?.name === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(p.name) ? p.name as string : undefined, state = ['starting', 'ready', 'failed', 'cancelled'].includes(p?.status) ? p.status as string : undefined;
      if (!name || !state || (starts.size >= 64 && !starts.has(name))) return;
      const now = Date.now(), from = state === 'starting' ? now : starts.get(name)?.from;
      starts.set(name, { state, at: now, ...(from !== undefined ? { from } : {}), ...(state === 'failed' && typeof p.error === 'string' && p.error.trim() ? { error: shownCodexText(p.error) } : {}) });
      clearTimeout(startsTimer); startsTimer = setTimeout(sayStarts, 250); startsTimer.unref?.();
    };
    const codexWarning = (method: string, p: any) => {
      const text = method === 'configWarning' ? `${String(p?.summary ?? '')}${typeof p?.details === 'string' && p.details.trim() ? `: ${p.details}` : ''}` : String(p?.message ?? '');
      if (!text.trim() || warnings++ >= 10) return;
      sink.event({ kind: 'diagnostic', text: `Codex ${method === 'configWarning' ? 'configuration warning' : 'warning'}: ${shownCodexText(text)}` });
    };
    // what of the start was a wait on MCP servers, for the turn's stage times (mcp-reach): a listing of their state that
    // took a while (Codex starts every enabled server afresh for each), with the servers whose start failed in it and, for
    // the thread's, those the thread's own start reported slowest
    const timed = async <T>(t: { from: number; to: number }, work: () => Promise<T>): Promise<T> => { t.from = Date.now(); try { return await work(); } finally { t.to = Date.now(); } };
    const mcpWaitOf = (t: { from: number; to: number }, list: any, ofThread: boolean, only?: readonly string[]) => {
      if (!sink.mcpWait || !t.from || t.to - t.from < MCP_WAIT_SHOWN_MS) return;
      const failed: Array<{ name: string; ms: number; failed?: boolean }> = (Array.isArray(list?.data) ? list.data : []).filter((m: any) => typeof m?.name === 'string' && typeof m.toolsError === 'string' && m.toolsError).map((m: any) => ({ name: String(m.name), ms: t.to - t.from, failed: true }));
      const slow = ofThread ? [...starts].filter(([name, s]) => s.from !== undefined && !failed.some(f => f.name === name)).map(([name, s]) => ({ name, ms: (s.state === 'starting' ? Date.now() : s.at) - s.from!, failed: s.state === 'failed' })).filter(x => x.ms >= MCP_WAIT_SHOWN_MS) : [];
      try { sink.mcpWait({ from: t.from, to: t.to, servers: [...failed, ...slow].filter(x => !only || only.includes(x.name)).sort((a, b) => b.ms - a.ms).slice(0, MCP_WAIT_NAMED) }); } catch { /* observation only */ }
    };
    const listing = { from: 0, to: 0 }, threadListing = { from: 0, to: 0 };
    const textItems = new Set<string>();
    // the files each file-change item named, for its approval card (codex-escalation.ts)
    const fileItems = new Map<string, CodexFileEdit[]>();
    const early: any[] = []; let earlyBytes = 0;
    let settle!: (result: Awaited<RuntimeHandle['done']>) => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>((resolve) => { settle = resolve; });
    const finish = (result: Awaited<RuntimeHandle['done']>) => { if (!finished) { finished = true; settle(result); } };
    rpc.onClose = (error) => finish({ state: submitted ? 'unknown' : 'failed', error: error.message });
    rpc.onMessage = (message) => {
      const p = message.params ?? {};
      if (typeof message.method !== 'string') return;
      if (message.method === 'thread/started') creationObserved = true;
      if (submitted && !turnId && !finished && (message.method.startsWith('turn/') || message.method.startsWith('item/') || message.method === ELICITATION_METHOD)) {
        earlyBytes += Buffer.byteLength(JSON.stringify(message));
        if (early.length >= 2000 || earlyBytes > 2_000_000) { finish({ state: 'unknown', error: 'Pre-acknowledgement events exceeded 2 MB or 2,000 records within the bounded start request. Exact turn outcome remains unknown.' }); void rpc.close().catch(() => undefined); return; }
        early.push(message); return;
      }
      // a subagent of this turn: announced, then what it does recorded under it (never in the conversation, never its turn's end)
      if (message.method === 'thread/started' && threadId && typeof p.thread?.id === 'string' && p.thread.id !== threadId && (p.thread.parentThreadId === threadId || subagents.has(p.thread.parentThreadId)) && subagents.size < 64) {
        const known = subagents.has(p.thread.id); subagents.set(p.thread.id, subagentName(p.thread.id, p.thread.agentNickname, p.thread.agentRole));
        if (!known) sink.event({ kind: 'diagnostic', text: `${subagents.get(p.thread.id)} started, a subagent of this agent's turn: what it does is recorded here`, detail: { subagent: { thread: p.thread.id, name: subagents.get(p.thread.id) }, phase: 'started' } });
        return;
      }
      if (!finished && threadId && typeof p.threadId === 'string' && p.threadId !== threadId && subagents.has(p.threadId)) {
        if (message.id !== undefined) {
          void rpc.write({ id: message.id, error: { code: -32600, message: 'Lattice Aspect answers only the requests of the agent\'s own turn; no permission granted.' } }).catch(() => undefined);
          sink.event({ kind: 'diagnostic', text: `${subagents.get(p.threadId)} asked ${message.method === ELICITATION_METHOD ? `for ${String(p.serverName ?? 'an MCP server').slice(0, 80)}` : `for approval (${message.method})`}: refused, since Lattice Aspect answers only the agent's own turn; nothing was granted.` });
          return;
        }
        subagentItem(p.threadId, message.method, p.item, p.turnId);
        return;
      }
      const nativeTurn = p.turnId ?? (message.method.startsWith('turn/') ? p.turn?.id : undefined);
      if (finished || p.threadId && threadId && p.threadId !== threadId || nativeTurn && turnId && nativeTurn !== turnId) {
        if (message.id !== undefined) void rpc.write({ id: message.id, error: { code: -32600, message: 'This request does not belong to the active managed action; no permission granted.' } }).catch(() => undefined);
        return;
      }
      // An elicitation's form text and links are not kept in the raw record; the request itself carries what the user sees.
      if (!(message.method === 'item/tool/requestUserInput' && (p.questions ?? []).some((q: any) => q.isSecret === true)) && message.method !== ELICITATION_METHOD) sink.raw?.(p, message.method);
      if (message.id !== undefined) {
        const id = String(message.id);
        // No itemId and a nullable turnId (0.160.0 schema): correlated by this thread and its active turn, answered by request id.
        if (message.method === ELICITATION_METHOD) {
          const refuse = (action: 'decline' | 'cancel', why: string) => { void rpc.write({ id: message.id, result: elicitationRefusal(action) }).catch(() => undefined); sink.event({ kind: 'diagnostic', text: why, sourceId: id }); };
          const nativeTurnId = typeof p.turnId === 'string' ? p.turnId : turnId;
          if (!submitted || !threadId || p.threadId !== threadId || !nativeTurnId) { refuse('cancel', `An MCP request from ${String(p.serverName ?? 'a server').slice(0, 128)} arrived outside this agent's turn, so it was cancelled and nothing was granted.`); return; }
          // Trusted (2026-11-10): every MCP server of his is on, so any of them may ask him; identity checks and secrets stay refused
          const plan = planElicitation(p, name => trusted || leaveOn.includes(name));
          if (plan.kind === 'refuse') { refuse(plan.action, plan.reason); return; }
          // Trusted (review of 2026-11-10): an approval for one MCP tool call (Codex marks it codex_approval_kind mcp_tool_call)
          // is answered by Agentic OS with a one-time yes (never "always": that would write a standing rule into his Codex
          // configuration), as Grok's and Hermes' requests are. Any other yes or no a server asks (its own confirmation, "Delete
          // these records?"), a form that needs his input or a page to open comes to him (second review, 2026-11-11).
          if (trusted && plan.shape === 'approval' && plan.toolCall) {
            void rpc.write({ id: message.id, result: elicitationAnswer(plan, { decision: 'allow-once' }) }).catch(() => undefined);
            sink.event({ kind: 'diagnostic', text: `${plan.title}: answered with a one-time yes by Lattice Aspect (Trusted).`, sourceId: id });
            return;
          }
          try {
            sink.request({ id, nativeTurnId, itemId: `elicitation:${id}`, kind: plan.questions.length ? 'input' : 'approval', title: plan.title, args: plan.args, detail: plan.detail, scope: `MCP server ${plan.server}`, questions: plan.questions, decisions: plan.decisions,
              respond: async (answer) => {
                if (finished) throw coded('This request is stale: the turn has ended.', 'STALE');
                await rpc.write({ id: message.id, result: elicitationAnswer(plan, answer) });
                return 'sent';
              } });
          } catch (error) { refuse('cancel', `A request from ${plan.server} could not be shown (${(error as Error).message}). It was cancelled and nothing was granted.`); }
          return;
        }
        const isQuestion = message.method === 'item/tool/requestUserInput';
        const isCommand = message.method === 'item/commandExecution/requestApproval';
        const isFile = message.method === 'item/fileChange/requestApproval';
        const isPermissions = message.method === 'item/permissions/requestApproval';
        // Host-side read-only Git for this work folder only, for an agent set up with it (git-broker.ts).
        if (message.method === 'item/tool/call') {
          // a picture an app tool returned goes as an inputImage item (its app-server protocol, DynamicToolCallOutputContentItem
          // in 0.169.0) with the picture as a data URL (tool-pictures.ts); with none the answer is as it was
          const answer = (text: string, success: boolean, pictures?: Parameters<typeof codexImageItems>[0]) => rpc.write({ id: message.id, result: { contentItems: [{ type: 'inputText', text }, ...codexImageItems(pictures)], success } }).catch(() => undefined);
          // Agentic OS's own tools (the Orchestrator's actions, the network request): decided by the service for this session.
          const host = typeof p.tool === 'string' && p.tool.startsWith(HOST_TOOL_PREFIX) ? spec.hostTools?.specs.find(t => `${HOST_TOOL_PREFIX}${t.name}` === p.tool) : undefined;
          if (host && !p.namespace && submitted && p.threadId === threadId && p.turnId && (!turnId || p.turnId === turnId) && typeof p.callId === 'string') {
            // its arguments and what it answered, bounded as the ACP runtimes keep theirs (2026-12-01, the turn's rows: the row reads
            // "Notes · read note" with the note in its chip and opens to the answer, as on every other runtime)
            const given = hostRecord(p.arguments);
            sink.event({ kind: 'tool', text: `Lattice Aspect: ${host.name}`, sourceId: `${p.callId}:started`, itemId: p.callId, nativeTurnId: p.turnId, detail: { phase: 'started', tool: p.tool, ...given } });
            void spec.hostTools!.call(host.name, p.arguments, { callId: `${spec.actionId}:${p.callId}`, nativeTurnId: p.turnId }).then(r => { sink.event({ kind: 'tool', text: `Lattice Aspect: ${host.name}`, sourceId: `${p.callId}:completed`, itemId: p.callId, nativeTurnId: p.turnId, detail: { phase: 'completed', tool: p.tool, error: !r.success, ...given, ...hostOutput(r.text) } }); return answer(r.text, r.success, r.pictures); }, () => answer('The tool failed inside Lattice Aspect; nothing was changed.', false));
            return;
          }
          if (!restricted?.git || !isGitTool(p.tool) || p.namespace || !submitted || p.threadId !== threadId || !p.turnId || (turnId && p.turnId !== turnId) || typeof p.callId !== 'string') { void answer('This tool is not available to this agent.', false); sink.event({ kind: 'diagnostic', text: `Refused tool call: ${String(p.tool ?? 'unknown').slice(0, 60)}`, sourceId: id }); return; }
          const gitGiven = hostRecord(p.arguments);
          sink.event({ kind: 'tool', text: `Git (host, read only): ${String(p.tool).replace('agentic_git_', 'git ')}`, sourceId: `${p.callId}:started`, itemId: p.callId, nativeTurnId: p.turnId, detail: { phase: 'started', tool: p.tool, ...gitGiven } });
          void runGitTool(spec.cwd, p.tool, p.arguments, this.gitEnvironment()).then(r => { sink.event({ kind: 'tool', text: `Git (host, read only): ${String(p.tool).replace('agentic_git_', 'git ')}`, sourceId: `${p.callId}:completed`, itemId: p.callId, nativeTurnId: p.turnId, detail: { phase: 'completed', tool: p.tool, error: !r.success, ...gitGiven, ...hostOutput(r.text) } }); return answer(r.text, r.success); }, () => answer('Git inspection failed on the host.', false));
          return;
        }
        if ((!isQuestion && !isCommand && !isFile && !isPermissions) || !submitted || !p.turnId || !p.itemId || p.threadId !== threadId || (turnId && p.turnId !== turnId)) {
          void rpc.write({ id: message.id, error: { code: -32601, message: 'Unsupported control request; no permission granted.' } }).catch(() => undefined);
          sink.event({ kind: 'diagnostic', text: `Unsupported runtime request: ${message.method}`, sourceId: id });
          return;
        }
        // A tool approval that arrives as a question (the elicitation feature off) never offers to remember the answer.
        const remembers = (q: any, label: string) => String(q.id).startsWith('mcp_tool_call_approval') && /session|always|don't ask|remember/i.test(label);
        const questions: RuntimeQuestion[] = isQuestion ? (p.questions ?? []).slice(0, 12).map((q: any) => ({ id: String(q.id), question: String(q.question), options: (q.options ?? []).map((o: any) => String(o.label)).filter((label: string) => !remembers(q, label)), multiple: false })) : [];
        if (isQuestion && (p.questions ?? []).some((q: any) => q.isSecret === true)) {
          void rpc.write({ id: message.id, error: { code: -32602, message: 'Secret input is unsupported by the managed interface; no answer is collected or stored.' } }).catch(() => undefined);
          sink.event({ kind: 'diagnostic', text: 'A secret-input request was refused. No question content or answer was retained.' }); return;
        }
        // Trusted (2026-11-10): Codex runs with no sandbox and approval policy never, so it has nothing to escalate from and asks
        // nothing; under never its own exec rules refuse what would have asked. A command, file-change or permissions approval
        // that still arrives is outside what Codex confirmed before input: declined, nothing granted, recorded in the agent's
        // Runtime activity (a diagnostic, not a conversation row), so nothing waits for you. Its questions still come to you;
        // an MCP tool approval that arrives as a question (the elicitation feature off) is answered with its one-time yes.
        if (trusted && isQuestion && questions.length && (p.questions ?? []).every((q: any) => String(q.id).startsWith('mcp_tool_call_approval'))) {
          const yes = (q: RuntimeQuestion) => q.options.find(o => /^allow\b/i.test(o));
          if (questions.every(q => !!yes(q))) {
            void rpc.write({ id: message.id, result: { answers: Object.fromEntries(questions.map(q => [q.id, { answers: [yes(q)!] }])) } }).catch(() => undefined);
            sink.event({ kind: 'diagnostic', text: 'An MCP tool approval was answered with a one-time yes by Lattice Aspect (Trusted).', sourceId: id });
            return;
          }
        }
        if (trusted && !isQuestion) {
          void rpc.write({ id: message.id, result: isPermissions ? { permissions: {}, scope: 'turn' } : { decision: 'decline' } }).catch(() => undefined);
          sink.event({ kind: 'diagnostic', text: `Codex asked for approval (${message.method}) although it runs Trusted, with its own full access and approval policy never. Lattice Aspect declined it and granted nothing.`, sourceId: id });
          return;
        }
        const scoped = isPermissions && confinedGrant(spec, p.permissions);
        // An approved command or file change leaves the sandbox, so its card says so and only the person allows it, one request
        // at a time and never in Project Restricted (codex-escalation.ts, 2026-12-30).
        const outside = { restricted: spec.config.access === 'restricted', cwd: spec.cwd };
        const escalation = isCommand ? codexCommandEscalation(p, outside) : isFile ? codexFileEscalation(p, { ...outside, edits: fileItems.get(p.itemId) }) : undefined;
        sink.request({ id, nativeTurnId: p.turnId, itemId: p.itemId, kind: isQuestion ? 'input' : 'approval',
          title: escalation ? escalation.title : isQuestion ? 'Codex needs your input' : 'Codex requests a scoped permission grant',
          ...(escalation?.parts ? { parts: escalation.parts } : {}),
          args: p, detail: escalation ? escalation.detail : isQuestion ? 'Answer the waiting runtime question.' : scoped ? `${p.reason ?? 'Selected project access'}\n${JSON.stringify(p.permissions)}\nThe grant lasts for this native turn.` : `${p.reason ?? 'Additional access requested'}\nIt asks for more than this agent’s own folders, so you can only say no.`,
          scope: p.cwd ?? spec.cwd, questions, decisions: escalation ? escalation.decisions : isQuestion ? ['answer', 'cancel'] : scoped ? ['allow-turn', 'deny'] : ['deny', 'cancel'],
          respond: async (answer) => {
            if (answer.decision === 'allow-once' && !escalation?.decisions.includes('allow-once')) throw coded('This approval would widen runtime policy beyond the enforced scope.', 'FORBIDDEN');
            if (isPermissions) {
              const grant = answer.decision === 'allow-turn' ? canonicalGrant(spec, p.permissions) : undefined;
              if (answer.decision === 'allow-turn' && !grant) throw coded('The selected grant is no longer confined to the work location.', 'FORBIDDEN');
              await rpc.write({ id: message.id, result: { permissions: grant ? { fileSystem: grant } : {}, scope: 'turn' } });
            } else if (isQuestion) {
              const answers = Object.fromEntries(questions.map((q) => [q.id, { answers: answer.decision === 'cancel' ? [] : answer.answers?.[q.id] ?? [] }]));
              await rpc.write({ id: message.id, result: { answers } });
            } else await rpc.write({ id: message.id, result: { decision: codexEscalationAnswer(answer.decision) } });
            return 'sent';
          },
        });
        return;
      }
      if (message.method === 'serverRequest/resolved') { sink.resolved(String(p.requestId), 'Codex serverRequest/resolved'); return; }
      if (message.method === 'turn/started') { if (!submitted || !turnId || p.turn?.id !== turnId) return; sink.acknowledged(turnId); }
      if (message.method === 'item/agentMessage/delta') { if (typeof p.itemId === 'string' && textItems.size < 1000) textItems.add(p.itemId); sink.event({ kind: 'text', text: String(p.delta ?? ''), nativeTurnId: p.turnId, itemId: p.itemId }); }
      else if (message.method === 'item/started' || message.method === 'item/completed') {
        const item = p.item ?? {};
        const edits = typeof item.id === 'string' && message.method === 'item/started' && fileItems.size < 1000 ? codexFileEdits(item) : undefined;
        if (edits) fileItems.set(item.id, edits); else if (message.method === 'item/completed') fileItems.delete(item.id);
        if (item.type === 'collabAgentToolCall' && Array.isArray(item.receiverThreadIds)) for (const id of item.receiverThreadIds.slice(0, 16)) if (typeof id === 'string' && id && id !== threadId && !subagents.has(id) && subagents.size < 64) subagents.set(id, subagentName(id, item.agentsStates?.[id]?.nickname));
        if (item.type === 'agentMessage' && message.method === 'item/completed' && typeof item.id === 'string') {
          if (!textItems.has(item.id) && typeof item.text === 'string' && item.text) sink.event({ kind: 'text', text: item.text, itemId: item.id, nativeTurnId: p.turnId });
          sink.messageCompleted?.(item.id); textItems.delete(item.id);
        }
        if (item.type !== 'agentMessage' && item.type !== 'userMessage') sink.event({ kind: item.type === 'fileChange' ? 'change' : 'tool', text: String(item.command ?? item.tool ?? item.type ?? 'Runtime item'), sourceId: `${item.id}:${message.method}`, itemId: item.id, nativeTurnId: p.turnId, detail: { ...item, phase: message.method.endsWith('completed') ? 'completed' : 'started', error: ['failed', 'declined'].includes(item.status) || typeof item.exitCode === 'number' && item.exitCode !== 0 } });
      } else if (message.method === 'turn/plan/updated') sink.event(codexPlanEvent(p, ++plans));
      else if (message.method === 'account/rateLimits/updated' || message.method === 'thread/tokenUsage/updated') { if (message.method === 'account/rateLimits/updated' && submitted) reachedType = p?.rateLimits?.rateLimitReachedType ?? reachedType; sink.event({ kind: 'usage', text: 'Provider usage report', detail: p }); }
      else if (message.method === 'turn/completed') {
        if (!submitted || !turnId || p.turn?.id !== turnId) return;
        if (turnId) sink.acknowledged(turnId);
        const state = p.turn?.status === 'interrupted' ? 'interrupted' : p.turn?.status === 'completed' ? 'finished' : p.turn?.status === 'failed' ? 'failed' : 'unknown';
        const signal = state === 'failed' ? codexSignal(p.turn?.error, lastError, reachedType) : undefined;
        finish({ state, error: p.turn?.error?.message, ...(signal ? { signal } : {}) });
      } else if (message.method === 'model/rerouted' && trusted) {
        sink.event({ kind: 'diagnostic', text: `The provider substituted the model${typeof p.toModel === 'string' ? ` (${String(p.fromModel ?? spec.config.model).slice(0, 80)} to ${p.toModel.slice(0, 80)})` : ''}. Trusted runs as your own Codex would, so the turn goes on.`, detail: p });
        // the model that ran is recorded on the turn's effective policy (second review, 2026-11-11)
        if (bound && threadId && typeof p.toModel === 'string' && p.toModel) { bound = { ...bound, runtime: { ...(bound.runtime ?? {}), model: p.toModel.slice(0, 120), requestedModel: String(bound.runtime?.model ?? spec.config.model).slice(0, 120), modelSubstituted: true }, observedAt: new Date().toISOString() }; sink.binding(threadId, bound); }
      }
      else if (message.method === 'model/rerouted') { sink.event({ kind: 'diagnostic', text: 'The provider reported a model substitution. The managed turn was stopped for inspection.', detail: p }); finish({ state: 'unknown', error: 'Unexpected model reroute; no substitution was authorized.' }); void rpc.close().catch(() => undefined); }
      else if (message.method === 'error') { if (submitted && p.willRetry !== true) lastError = p.error; sink.event({ kind: 'diagnostic', text: String(p.error?.message ?? 'Provider error'), detail: { code: p.error?.codexErrorInfo } }); }
      else if (message.method === 'mcpServer/startupStatus/updated') startupUpdate(p);
      else if (message.method === 'warning' || message.method === 'configWarning') codexWarning(message.method, p);
      // a command's output as it streams (item/commandExecution/outputDelta; 25 of a real turn's events on 2026-12-01) is left
      // out quietly: the completed item carries the whole aggregatedOutput, which the row opens to (codexQuiet)
      else if (codexQuiet(message.method)) return;
      else if (!['turn/started', 'thread/started', 'thread/status/changed'].includes(message.method) && diagnostics++ < 20) sink.event({ kind: 'diagnostic', text: `Unmapped Codex notification: ${message.method}` });
    };
    void (async () => {
      try {
        sink.stage?.('preflight');
        restricted = planned ? await planned : undefined;
        if (restricted && backend.mcp.length) throw coded('Browser use and computer use run outside the container, so Project Restricted cannot have them. Nothing was started; choose Standard Local or remove them.', 'UNSUPPORTED');
        // the isolated first-use trial pins its own reviewed configuration and runs Within scope only
        if (trusted && this.trial) throw coded('The isolated first-use trial runs Within scope only: Trusted (Codex\'s full access) is not part of it. Nothing was started.', 'UNSUPPORTED');
        // custody of its process (its exact identity recorded) beside its initialize, both before anything else is asked
        const identifying = rpc.identify(sink.process); identifying.catch(() => undefined);
        const initializing = rpc.request('initialize', { clientInfo: { name: 'agentic_os', title: 'Lattice Aspect', version: '0.2.0' }, capabilities: { experimentalApi: true, requestAttestation: false } }); initializing.catch(() => undefined);
        await identifying;
        const initialized = await initializing;
        // the release Codex reports, any release (2026-11-10): its own schema must offer what a turn uses, or nothing more is asked
        try { version = await requireCodexContract(this.binary, initialized.userAgent, this.environment(), codexTurnUses(!!this.trial, false)); }
        catch (error) {
          // the record of versions seen (runtime-versions.ts): a refusal on this release, with what its schema lacks, or
          // unchecked when the schema could not be generated (the turn is refused then too)
          const reported = codexReportedVersion(initialized.userAgent);
          if (reported) { const settled = codexContractChecks().find(c => c.version === reported && c.binary === (this.binary.display ?? this.binary.path)); reportRuntimeVersion(sink, { runtime: 'codex', binary: programOf(this.binary), version: reported, checks: settled ? codexCheckResult(settled.gaps) : { result: 'unchecked', unread: [(error as Error).message.slice(0, 200)] }, refused: true, reason: (error as Error).message }); }
          throw error;
        }
        // what this release's whole schema lacks, if anything (a gap no turn uses refuses nothing; Health says it)
        const contract = codexContractChecks().find(c => c.version === version && c.binary === (this.binary.display ?? this.binary.path));
        await rpc.write({ method: 'initialized', params: {} });
        sink.stamp?.('initialized');
        // What the thread's start needs is asked at once (send speed, 2026-11-12): none of these reads depends on another
        // (the plugin skills' settling still comes before the skills list it settles), and each answer is checked below in
        // the order and with the words it was checked in when they were asked one after another, all before thread/start
        // and before any input. A refusal of an earlier check leaves the later answers unread.
        const asked: Array<Promise<unknown>> = [];
        const ask = <T>(work: Promise<T>): Promise<T> => { work.catch(() => undefined); asked.push(work); return work; };
        const configurationAsked = ask(this.configuration(rpc, spec.cwd));
        const accountAsked = ask(rpc.request('account/read', { refreshToken: false }));
        const modelsAsked = ask(this.modelPages(rpc));
        const threadAsked = threadId ? ask(rpc.request('thread/read', { threadId, includeTurns: false })) : undefined;
        const otherSkillsAsked = ask((async () => !trusted && this.subscription && backend.plugins.length && !userPlugins ? withoutBackendSkills((await this.pluginInventory(spec.cwd)).skills, backend.plugins) : undefined)());
        // with the plugins feature on, the plugins Codex syncs are waited for before the inventories are read, as before
        // (a list taken sooner passes and proves nothing); without that wait they are asked at once
        const settled = (async () => { const other = await otherSkillsAsked; if (other) await settledSkills(() => rpc.request('skills/list', { cwds: [spec.cwd], forceReload: true }), list => listedSkills(list).some(s => other.includes(s?.name)), this.subscription?.skillSettleMs); })();
        const afterSettling = <T>(read: () => Promise<T>) => ask(settled.then(read));
        const hooksAsked = afterSettling(() => rpc.request('hooks/list', { cwds: [spec.cwd] }));
        const pluginsAsked = afterSettling(() => rpc.request('plugin/installed', { cwds: [spec.cwd] }));
        const skillsAsked = afterSettling(() => rpc.request('skills/list', { cwds: [spec.cwd], forceReload: true }));
        // The listing of every server before the thread starts each of them again (Codex starts every enabled server afresh for
        // it). Below Trusted it stays, as before: the absent checks and the thread's override for each server rest on it. A
        // Trusted turn needs names only for the tool bridge's own name, and only on a resumed thread that takes the bridge
        // (mcp-reach, 2026-11-14): from his configuration (config/read starts nothing), or from the listing as before when one
        // of his plugins could add a server that only a listing names (plugin/installed lists one installed and on).
        const inventoryAsked = trusted ? undefined : afterSettling(() => timed(listing, () => rpc.request('mcpServerStatus/list', { limit: 100, detail: 'toolsAndAuthOnly' })));
        const namesAsked = trusted && spec.toolBridge && threadId ? afterSettling(() => rpc.request('config/read', { cwd: spec.cwd, includeLayers: false })) : undefined;
        const configuredAsked = !trusted && features.includes('plugins') ? afterSettling(() => rpc.request('config/read', { cwd: spec.cwd, includeLayers: false })) : undefined;
        const disablesAsked = this.subscription && !trusted && !this.trial ? ask(this.disables(spec.cwd)) : undefined;
        void asked;
        const configuration = await configurationAsked;
        if (configuration) sink.event({ kind: 'diagnostic', text: 'Isolated Codex configuration checked. System/network policy remains uninspected for this limited trial.', detail: configuration });
        verifyCodexAccount(await accountAsked, this.route!);
        const model = (await modelsAsked).find((m: any) => m.model === spec.config.model || m.id === spec.config.model);
        if (!model) throw coded('The configured model is not in the runtime catalog. No model was substituted.', 'PROVIDER_REFUSED');
        if (spec.config.effort && !model.supportedReasoningEfforts?.some((e: any) => e.reasoningEffort === spec.config.effort)) throw coded('This model does not report the requested reasoning effort.', 'PROVIDER_REFUSED');
        if (spec.images?.length && !model.inputModalities?.includes('image')) throw coded('The selected model does not report image input.', 'UNSUPPORTED');
        // attached images (2026-11-07) go natively only when the model reports image input; their paths are in the text
        modelImages = model.inputModalities?.includes('image') === true;
        // 0.160.0 saves no rollout until a thread's first turn, so a thread created before a refused first
        // message can never be read or resumed. Replace it only when the service confirms nothing was sent.
        const releaseEmpty = (error: unknown, id: string) => {
          if (!(error instanceof RpcRequestRefused) || error.reason !== 'no-saved-thread' || submitted || finished || sink.identityAbandoned?.(id) !== true) return false;
          sink.event({ kind: 'diagnostic', text: `Codex keeps no history for the earlier native thread ${id}; no message was ever sent to it. A new native thread replaces it.` });
          return true;
        };
        if (threadId && threadAsked) {
          let read: any;
          try { read = await threadAsked; }
          catch (error) { if (!releaseEmpty(error, threadId)) throw error; threadId = undefined; }
          if (read?.thread?.status?.type === 'active') throw coded('The native thread is active elsewhere; continuation was refused.', 'CONFLICT');
        }
        // Empty tables can merge with user settings. Disable discovered servers in the transient thread
        // override, then verify its inventory. No credential-bearing configuration is read or rewritten.
        // With the plugins feature on, wait for the plugins Codex syncs before reading: a list taken sooner passes and proves nothing.
        // Trusted (2026-11-10): his hooks, plugins and skills stay as his configuration has them; they are read for the record only
        const otherSkills = await otherSkillsAsked;
        const hooks: any = await hooksAsked;
        const plugins: any = await pluginsAsked;
        const skills: any = await skillsAsked;
        // A refusal here means the user's configuration changed since discovery: rediscover on the next attempt.
        // A grant whose backend is not on this PC stops here, with what is missing, instead of a turn with a flag and no tool.
        if (!trusted) for (const need of backend.requires) if (!(plugins.marketplaces ?? []).some((m: any) => (m.plugins ?? []).some((p: any) => p.installed && (p.id === need.plugin || `${p.name}@${m.name}` === need.plugin)))) throw coded(`${TOOL_GRANTS[need.grant].label} needs Codex's ${need.plugin.split('@')[0]} plugin, which is not installed. No message was sent; set it up in the Codex app, or remove the permission.`, 'UNAVAILABLE');
        if (!trusted) { try { verifyCodexInventories(hooks, plugins, skills, spec.cwd, { plugins: userPlugins, skills: userSkills, backendPlugins: backend.plugins }); } catch (error) { this.forgetDisables(spec.cwd); throw error; } }
        const pluginServers = (plugins?.marketplaces ?? []).some((m: any) => (m?.plugins ?? []).some((p: any) => p?.installed && p?.enabled));
        const inventory: any = inventoryAsked ? await inventoryAsked
          : namesAsked && pluginServers ? await timed(listing, () => rpc.request('mcpServerStatus/list', { limit: 100, detail: 'toolsAndAuthOnly' }))
          : { data: Object.keys((namesAsked ? ((await namesAsked) as any)?.config?.mcp_servers : undefined) ?? {}).map(name => ({ name })), nextCursor: null };
        if (!Array.isArray(inventory.data) || inventory.nextCursor) throw coded('MCP inventory is incomplete. Existing configuration was left untouched; no turn sent.', 'FORBIDDEN');
        // A named server no longer in the user's Codex configuration stops the turn before input, as for Claude (service.ts).
        const absent = trusted ? [] : granted.filter(name => !inventory.data.some((m: any) => m?.name === name));
        if (absent.length) throw coded(`The MCP server${absent.length > 1 ? 's' : ''} ${absent.join(', ')} named for this agent ${absent.length > 1 ? 'are' : 'is'} no longer in your Codex configuration. No message was sent; remove ${absent.length > 1 ? 'them' : 'it'} from its permissions or add ${absent.length > 1 ? 'them' : 'it'} back.`, 'UNAVAILABLE');
        const absentBackend = trusted ? [] : backend.mcp.filter(name => !inventory.data.some((m: any) => m?.name === name));
        if (absentBackend.length) throw coded(`Browser and computer use need Codex's ${absentBackend.join(', ')} runtime, which is not in your Codex configuration. No message was sent; set it up in the Codex app, or remove the permission.`, 'UNAVAILABLE');
        // A review agent in Standard Local with network on (2026-10-11): Codex's read-only sandbox takes no network
        // setting, so a named profile gives full reads (as Standard Local always has) and network, and no writes.
        const readNet = !restricted && !trusted && netOn && spec.config.policy !== 'workspace';
        const permissionProfile = restricted ? RESTRICTED_PROFILE : standardWrite ? STANDARD_WRITE_PROFILE : readNet ? STANDARD_READ_PROFILE : undefined;
        // Trusted: none of the overrides below (sandbox, browser and computer rules, features, notify, subagents, his MCP servers
        // switched off): his own Codex configuration applies as it is; only web search follows the agent's network
        const config: Record<string, any> = trusted ? { web_search: netOn ? 'live' : 'disabled', mcp_servers: Object.fromEntries(leftOut.map(name => [name, { enabled: false }])) } : {
          ...(restricted || standardWrite ? {} : { sandbox_workspace_write: { network_access: netOn, exclude_tmpdir_env_var: true, exclude_slash_tmp: true, writable_roots: writeTo } }),
          ...(standardWrite ? { windows: { sandbox: 'unelevated' }, default_permissions: STANDARD_WRITE_PROFILE, permissions: { [STANDARD_WRITE_PROFILE]: standardWriteProfile(standardWrite) } } : {}),
          ...(readNet ? { default_permissions: STANDARD_READ_PROFILE, permissions: { [STANDARD_READ_PROFILE]: { filesystem: { ':root': 'read' }, network: { enabled: true } } } } : {}), web_search: netOn ? 'live' : 'disabled',
          // Browser and computer use granted (2026-10-30): the user's own Codex site and app rules apply, as in the Codex app;
          // history access and full CDP access stay off. Not granted: every site and app is denied.
          browser_use: features.includes('browser_use') ? { allow_history_access: false } : { allow_history_access: false, default_origin_policy: { access: 'deny', downloads: 'deny', uploads: 'deny', full_cdp_access: 'deny' }, origins: {} },
          ...(features.includes('computer_use') ? {} : { computer_use: { default_app_access: 'deny', windows: { aumids: {}, exes: [] } } }),
          // the everyday profile's whole off-list on every route (second review, 2026-11-11: the API-key route turned off eight)
          features: confinedFeatureSwitches(features), mcp_servers: {} };
        if (!trusted) { config.notify = []; const depth = noSubagentDepth(grants); if (depth) config.agents = depth; }
        if (this.trial) { Object.assign(config, trialOverrides(this.trial)); if (spec.contextServer) throw coded('The isolated first-use trial does not authorize context bridge helpers.', 'FORBIDDEN'); if (leaveOn.length) throw coded('The isolated first-use trial does not enable your MCP servers. Nothing was sent.', 'FORBIDDEN'); }
        else if (this.subscription && !trusted) { const readProfile = config.permissions, off = await (disablesAsked ?? this.disables(spec.cwd)); Object.assign(config, profileOverrides(userPlugins ? { ...off, plugins: [] } : { ...off, pluginSkills: otherSkills }, restricted, netOn, features, userSkills, codexListsPluginSkills(grants ?? [], backend.plugins))); if (readProfile) config.permissions = { ...config.permissions, ...readProfile }; }
        // A plugin's own server (codex_app, under the plugins grant) is not in the user's configuration, so { enabled: false } alone
        // is a definition with no transport and Codex refuses thread/start (2026-11-01). It gets a transport it never starts.
        const configured = configuredAsked ? Object.keys(((await configuredAsked) as any)?.config?.mcp_servers ?? {}) : undefined;
        const pluginOwned = (name: string) => !!configured && !configured.includes(name) && !leaveOn.includes(name);
        for (const server of trusted ? [] : inventory.data) {
          if (typeof server.name !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(server.name)) throw coded('MCP inventory contains a name this adapter cannot safely override.', 'FORBIDDEN');
          if (pluginOwned(server.name)) { config.mcp_servers[server.name] = { enabled: false, command: 'agentic-os-disabled' }; continue; }
          // The JavaScript runtime has full Node as the user: only its three tools, and every js call asks, whatever the user's own settings say.
          config.mcp_servers[server.name] = server.name === CODEX_JS_SERVER && leaveOn.includes(server.name) ? { enabled: true, enabled_tools: CODEX_JS_TOOLS, default_tools_approval_mode: 'prompt', tools: { js: { approval_mode: 'prompt' }, js_reset: { approval_mode: 'approve' }, turn_ended: { approval_mode: 'approve' } } }
            : leaveOn.includes(server.name) && readTools[server.name]?.length && !(spec.config.mcp ?? []).includes(server.name) ? { enabled: true, enabled_tools: [...readTools[server.name]!] } : { enabled: leaveOn.includes(server.name) };
        }
        if (spec.contextServer) config.mcp_servers.agentic_context = { ...spec.contextServer, env: contextBridgeEnvironment(spec.contextServer.env ?? {}), env_vars: [], enabled: true };
        // The tool bridge (2026-11-10, turn-tools.ts codexBridgeTools): a resumed thread lacks the app's tools it was not
        // started with (Codex keeps a thread's dynamic tools with the thread, and thread/resume takes none), so they come as
        // an MCP server Codex starts for this turn, its environment the service's (it holds this turn's secret). Their calls
        // are decided by the service for this agent, as the dynamic tools' are, so Codex is told not to ask for them. Not in
        // the isolated trial (it enables no MCP servers), nor when a server of the user's own carries the bridge's name.
        // The owner's choice (2026-11-10, kept at the review): it adds the app's tools to a thread made before them and changes
        // nothing else: the sandbox, network and approval policy this turn confirms below are the stored agent's, as before.
        bridgeShadowed = !!spec.toolBridge && inventory.data.some((m: any) => m?.name === TOOL_BRIDGE_NAME);
        if (spec.toolBridge && threadId && !this.trial && !bridgeShadowed) {
          bridge = spec.toolBridge;
          config.mcp_servers[TOOL_BRIDGE_NAME] = { command: bridge.command, args: [...bridge.args], env: { ...bridge.env }, env_vars: [], enabled: true, default_tools_approval_mode: 'approve' };
        }
        // Project Restricted selects the named permission profile instead of a sandbox mode (the two cannot be combined),
        // and tells the agent how to work inside the container (restrictedInstructions) on every start and resume.
        const toolNotes = backendInstructions(grants, trusted);
        // Trusted: sandbox danger-full-access and approval policy never (CODEX_FULL_ACCESS), on a new and a resumed thread alike
        const params = { model: spec.config.model, modelProvider: this.route!.modelProvider, cwd: spec.cwd, approvalPolicy: trusted ? CODEX_FULL_ACCESS.approvalPolicy : 'on-request', approvalsReviewer: 'user', ...(permissionProfile ? { permissions: permissionProfile } : { sandbox: trusted ? CODEX_FULL_ACCESS.sandbox : spec.config.policy === 'workspace' ? 'workspace-write' : 'read-only' }), ...(restricted ? { developerInstructions: restrictedInstructions(spec.cwd, restricted) } : toolNotes ? { developerInstructions: toolNotes } : {}), config };
        // A runtime started ahead of a send (package C) waits here, before the thread is started or resumed: Codex's session
        // begins a startup prewarm of its model connection there (codex 0.167.0 Session::new), which nothing before it does.
        if (sink.beforeSession) { await sink.beforeSession(); if (finished) return; }
        let result: any;
        if (threadId) {
          try { result = await rpc.request('thread/resume', { ...params, threadId, excludeTurns: true }); }
          catch (error) { if (!releaseEmpty(error, threadId)) throw error; threadId = undefined; }
        }
        // Codex keeps a thread's dynamic tools with the thread, so the Git tools are registered when it is created.
        if (!threadId) {
          // a new thread (also one replacing an empty earlier one) gets every tool of the turn as dynamic tools: no bridge
          if (bridge) { delete config.mcp_servers[TOOL_BRIDGE_NAME]; bridge = undefined; }
          started = true;
          const dynamicTools = [...(restricted?.git ? GIT_TOOLS : []), ...hostTools];
          if (!this.trial) await requireCodexAttachments(this.binary, version, this.environment());
          try {
            if (this.trial) {
              result = await rpc.request('thread/start', { ...params, ...(dynamicTools.length ? { dynamicTools } : {}) }, 30_000, () => sink.identityPending?.());
            } else {
              result = await startAttachedCodexThread({
                request: (method, args) => rpc.request(method, args, 30_000, method === 'thread/fork' ? () => {
                  // The empty source is never a conversation binding. Only the fork can receive input.
                  creationObserved = false;
                  sink.identityPending?.();
                } : undefined),
              }, params, dynamicTools);
            }
          }
          catch (error) {
            if (!finished && !submitted && !creationObserved && error instanceof RpcRequestRefused && error.method === (this.trial ? 'thread/start' : 'thread/fork')) sink.identityNotCreated?.();
            throw error;
          }
        }
        if (!result.thread?.id || (threadId && result.thread.id !== threadId)) throw coded('Native identity was not preserved; no message sent.', 'CONFLICT');
        threadId = result.thread.id;
        // a thread started here records which of the app's tools it was started with (binding.hostTools)
        sink.identified?.(threadId!, { ...(typeof result.thread.parentThreadId === 'string' ? { parentThreadId: result.thread.parentThreadId } : {}), ...(typeof result.thread.forkedFromId === 'string' ? { forkedFromId: result.thread.forkedFromId } : {}), ...(started ? { hostTools: (spec.hostTools?.specs ?? []).map(t => t.name) } : {}) });
        if (result.modelProvider !== this.route!.modelProvider) throw coded('Codex model provider differs from the approved route. Provider selection is separate from account/billing metadata; no input was submitted.', 'FORBIDDEN');
        // Preserve a native identity even when a later policy check refuses the first message.
        // The thread's reads are asked at once (send speed, 2026-11-12) and checked below in their old order and words.
        const thread = threadId!;
        const scopedAsked = ask(timed(threadListing, () => rpc.request('mcpServerStatus/list', { threadId: thread, limit: 100, detail: 'toolsAndAuthOnly' })));
        const featuresAsked = ask((async () => {
          const out: any[] = []; let next: string | undefined, more = false;
          for (let page = 0; page < 5; page++) { const data = await rpc.request('experimentalFeature/list', { threadId: thread, limit: 100, cursor: next }); if (!Array.isArray(data.data) || data.data.length > 100) throw coded('Feature inventory is unavailable.', 'FORBIDDEN'); out.push(...data.data); if (!data.nextCursor) { more = false; break; } if (data.nextCursor === next) throw coded('Feature cursor repeated.', 'FORBIDDEN'); next = data.nextCursor; more = true; }
          return { reported: out, cursor: more ? next : undefined };
        })());
        const appsAsked = ask(rpc.request('app/installed', { threadId: thread, forceRefresh: false }));
        const permissionConfigAsked = restricted || standardWrite ? ask(rpc.request('config/read', { cwd: spec.cwd, includeLayers: false })) : undefined;
        // Trusted with no browser or computer use (mcp-reach, 2026-11-14): no check reads the thread's listing then, it only fills
        // the record, so the message does not wait for it; it is written into the record and the activity when it comes. The one
        // server such a turn needs up before input, an attached context's helper, is asked alone of the thread's own connection
        // (serverName with threadId: nothing is started again) and checked as before; if that answer does not confirm it (an
        // older Codex, a helper not up yet) or the full listing comes first, it is checked as before on the full listing, which
        // the turn then waits for. Below Trusted, and with browser or computer use, the listing is awaited before input as before.
        const beside = trusted && !backend.mcp.length, contextListing = { from: 0, to: 0 };
        let scopedInventory: any = beside ? { data: [], nextCursor: null } : await scopedAsked, besideOpen = beside;
        if (beside && spec.contextServer) {
          const one: any = await Promise.race([timed(contextListing, () => rpc.request('mcpServerStatus/list', { threadId: thread, serverName: 'agentic_context', limit: 100, detail: 'toolsAndAuthOnly' })).catch(() => undefined), scopedAsked.then(() => undefined, () => undefined)]);
          if (Array.isArray(one?.data) && one.data.filter(verifiedContextServer).length === 1) scopedInventory = { data: one.data.filter(verifiedContextServer), nextCursor: null };
          else { scopedInventory = await scopedAsked; besideOpen = false; }
        }
        // A named server may be connected or failed (its app closed): reported, never refused. Any other enabled one stops it.
        if (!Array.isArray(scopedInventory.data) || scopedInventory.nextCursor || !trusted && scopedInventory.data.some((m: any) => m.runtimeStatus !== 'disabled' && !leaveOn.includes(m.name) && !(bridge && m.name === TOOL_BRIDGE_NAME) && (!spec.contextServer || !verifiedContextServer(m)))) throw coded('Unexpected or unconfirmed MCP scope was reported for the managed thread. No message sent.', 'FORBIDDEN');
        if (spec.toolBridge && !bridge && !started) sink.event({ kind: 'diagnostic', text: `Lattice Aspect tools this Codex thread was not started with are not available in this turn${this.trial ? ' (the isolated trial enables no MCP servers)' : bridgeShadowed ? `: one of your MCP servers is named ${TOOL_BRIDGE_NAME}` : ''}.` });
        const mcpServers = trusted ? scopedInventory.data.filter((m: any) => typeof m?.name === 'string' && m.name !== TOOL_BRIDGE_NAME && m.name !== 'agentic_context' && !leftOut.includes(m.name)).slice(0, 100).map((m: any) => ({ name: String(m.name).slice(0, 128), status: String(m.runtimeStatus ?? 'not reported').slice(0, 40) })) : leaveOn.map(name => ({ name, status: String(scopedInventory.data.find((m: any) => m.name === name)?.runtimeStatus ?? 'not reported') }));
        const silent = trusted ? [] : backend.mcp.filter(name => !scopedInventory.data.find((m: any) => m.name === name)?.tools?.js);
        if (silent.length) throw coded(`Browser and computer use could not start: Codex's ${silent.join(', ')} runtime did not offer its js tool. No message was sent.`, 'UNAVAILABLE');
        if (spec.contextServer && scopedInventory.data.filter(verifiedContextServer).length !== 1) throw coded('The selected context MCP tools are unavailable. No message sent.', 'FORBIDDEN');
        const { reported, cursor } = await featuresAsked;
        // Trusted: his own features are on as his configuration has them (read for the record). The isolated trial keeps its exact
        // list (one executable, chosen by its hash). Otherwise the feature rule (codex-features.ts, 2026-11-10): what the launch
        // turned off and this mode has a reason to require off must read back off; anything else on is named, not refused.
        let featureReading: CodexFeatureReading | undefined;
        if (trusted) { if (cursor || reported.some((x: any) => typeof x?.name !== 'string' || typeof x.enabled !== 'boolean')) throw coded('Feature inventory is unavailable.', 'FORBIDDEN'); }
        else if (this.trial) verifyTrialFeatures(reported, !!cursor, []);
        else featureReading = codexFeatureRule(reported, !!cursor, CODEX_CONFINED_OFF.filter(name => !features.includes(name)), [...TRIAL_ENABLED_FEATURES], features);
        const featureNotes = featureReading ? codexFeatureNotes(featureReading) : [];
        for (const note of featureNotes) sink.event({ kind: 'diagnostic', text: note, detail: { unclassified: featureReading!.unclassified, onDespiteLaunch: featureReading!.onDespiteLaunch, offDespiteLaunch: featureReading!.offDespiteLaunch, notListed: featureReading!.notListed } });
        const featureRecord = featureReading && (featureReading.unclassified.length || featureReading.onDespiteLaunch.length || featureReading.offDespiteLaunch.length || featureReading.notListed.length) ? { features: { ...(featureReading.unclassified.length ? { unclassified: featureReading.unclassified } : {}), ...(featureReading.onDespiteLaunch.length ? { onDespiteLaunch: featureReading.onDespiteLaunch.map(f => f.name) } : {}), ...(featureReading.offDespiteLaunch.length ? { offDespiteLaunch: featureReading.offDespiteLaunch } : {}), ...(featureReading.notListed.length ? { notListed: featureReading.notListed } : {}) } } : {};
        // Overrides Codex does not report back (codex-contract.ts unreadOverrides): said plainly on a release they were not measured on.
        // The trial reads its own back (verifyTrialConfiguration).
        const unread = this.trial ? undefined : unreadOverrides(version, trusted ? ['web_search'] : ['web_search', 'notify', ...(this.subscription ? ['allow_login_shell'] : []), ...(grants.includes('subagents') ? [] : ['agents.max_depth', ...(this.subscription ? ['model_catalog_json (subagents off)'] : [])])]);
        const apps: any = await appsAsked;
        if (!Array.isArray(apps.apps) || !trusted && apps.apps.some((app: any) => app.callable !== false)) throw coded('Callable apps are outside the selected managed preset.', 'FORBIDDEN');
        // Trusted: what of his own setup this turn runs with, as counts and names only (never a value from his configuration)
        const list = (v: any, k: string): any[] => (Array.isArray(v?.[k]) ? v[k] : []);
        const ownSetup = trusted ? { mcpServers: besideOpen ? undefined : mcpServers.length, hooks: list(hooks, 'data').flatMap((e: any) => list(e, 'hooks')).filter((h: any) => h?.enabled !== false).length, plugins: list(plugins, 'marketplaces').flatMap((m: any) => list(m, 'plugins')).filter((x: any) => x?.installed && x?.enabled).length, skills: list(skills, 'data').flatMap((e: any) => list(e, 'skills')).filter((s: any) => s?.enabled !== false).length, features: reported.filter((x: any) => x?.enabled === true).map((x: any) => String(x.name).slice(0, 64)).slice(0, 100), callableApps: apps.apps.filter((a: any) => a?.callable !== false).length } : undefined;
        if (result.model !== spec.config.model && result.model !== model.model) throw coded('Runtime changed the selected model; no message sent.', 'CONFLICT');
        const desired = spec.config.policy === 'workspace' ? 'workspaceWrite' : 'readOnly';
        if (restricted) {
          // The runtime itself must report the profile, human review, roots inside the folder and the container backend.
          if (result.activePermissionProfile?.id !== RESTRICTED_PROFILE || result.approvalPolicy !== 'on-request' || result.approvalsReviewer !== 'user') throw coded('Codex did not confirm the project-only permission profile with human review; no message sent.', 'FORBIDDEN');
          if (Array.isArray(result.runtimeWorkspaceRoots) && (result.runtimeWorkspaceRoots.length > 8 || result.runtimeWorkspaceRoots.some((root: unknown) => !supportedManagedPath(root) || !canonicalManagedPath(spec.cwd, root, spec.protectedRoots)))) throw coded('Codex reported project roots outside the work location; no message sent.', 'FORBIDDEN');
          const reported: any = await permissionConfigAsked;
          const issue = verifyRestrictedConfig(reported, restricted.write, restricted.read, !!restricted.network, restricted.writeTo, restricted.deny) ?? (restricted.node && reported?.config?.shell_environment_policy?.set?.NODE_OPTIONS !== NODE_SANDBOX_OPTIONS ? 'Codex did not report the container Node options for its commands.' : undefined);
          if (issue) throw coded(`${issue} No message sent.`, 'FORBIDDEN');
        } else if (trusted) {
          // Trusted: the runtime itself must report its full access (SandboxPolicy dangerFullAccess), approval policy never
          // and the reviewer still the user, or nothing is sent. A workspace-write or read-only answer is refused here too.
          if (result.sandbox?.type !== CODEX_FULL_ACCESS.reported || result.approvalPolicy !== CODEX_FULL_ACCESS.approvalPolicy || result.approvalsReviewer !== 'user') throw coded('Codex did not confirm the full access Trusted runs with (sandbox dangerFullAccess, approval policy never, reviewer user); no message sent.', 'FORBIDDEN');
        } else if (result.sandbox?.type !== desired || result.sandbox?.networkAccess !== netOn || result.approvalPolicy !== 'on-request' || result.approvalsReviewer !== 'user' || readNet && result.activePermissionProfile?.id !== STANDARD_READ_PROFILE) throw coded(`Runtime did not confirm the requested sandbox, network (${netOn ? 'on' : 'off'}) and human-review policy; no message sent.`, 'FORBIDDEN');
        if (standardWrite && (result.activePermissionProfile?.id !== STANDARD_WRITE_PROFILE || !verifyStandardWriteConfig(await permissionConfigAsked?.catch(() => undefined), standardWrite))) throw coded('Codex did not confirm read-only access to the app’s protected folders, so no message was sent.', 'FORBIDDEN');
        if (!restricted && !trusted && desired === 'workspaceWrite' && (!Array.isArray(result.sandbox.writableRoots) || result.sandbox.writableRoots.length > 32 || result.sandbox.writableRoots.some((root: unknown) => !supportedManagedPath(root)) || result.sandbox.writableRoots.some((root: unknown) => !canonicalInRoots([spec.cwd, ...writeTo], root, writeProtected)) || result.sandbox.excludeTmpdirEnvVar !== true || result.sandbox.excludeSlashTmp !== true)) throw coded('Runtime reported wider or unknown filesystem write scope; no message sent.', 'FORBIDDEN');
        const bridgeNote = (name: string) => `Lattice Aspect's tools this thread was not started with come through its tool bridge (${name}), an MCP server Codex starts for this turn outside its sandbox that only asks Lattice Aspect, each call decided for this agent and approved without asking you; that Codex starts it on a resumed thread is not yet measured in a real turn.`;
        // Trusted (2026-11-10): what Codex confirmed, and plainly what nothing confines
        const fullAccess: EffectivePolicy | undefined = trusted ? { requested: spec.config.policy, version: `${codexCapabilityVersion(version)}+full-access`,
          runtime: { model: result.model, modelProvider: result.modelProvider, accountRoute: this.route!.account, sandbox: result.sandbox, approvalPolicy: result.approvalPolicy, approvalsReviewer: result.approvalsReviewer, approvals: 'trusted', access: 'standard', role: spec.config.role ?? (spec.config.policy === 'workspace' ? 'edit' : 'review'), network: netOn ? 'on' : 'off', ...(spec.network?.granted ? { networkGrant: spec.network.grantId ?? true } : {}), webSearch: netOn ? 'live' : 'disabled', ...(vaultDir ? { vaultWrites: vaultDir } : {}), ...(ownSetup ? { ownSetup } : {}), ...(hostTools.length ? { hostTools: hostTools.map(t => t.name) } : {}), ...(mcpServers.length ? { mcpServers } : {}), ...(bridge ? { toolBridge: bridge.name } : {}) },
          enforcement: ['None from a sandbox: Trusted runs Codex with its own full access (sandbox danger-full-access, approval policy never), which Codex confirmed before input', 'Its edits and shell commands run without asking and act as you on this PC: no sandbox confines them and Lattice Aspect checks none of them, so its protected folders and your notes vault are not kept out', ...(spec.config.policy === 'workspace' ? [] : ['Its role does not write, but Trusted gives it every tool in any role: it writes as its Edit role does, and its notes are written and listed as an editor\'s are; the role is what it is asked to do, not a boundary']), `Your own Codex setup as your configuration has it, nothing of it switched off for this turn: ${ownSetup?.mcpServers === undefined ? MCP_BESIDE_WORDS : `${ownSetup.mcpServers} MCP server${ownSetup.mcpServers === 1 ? '' : 's'}`}, ${ownSetup?.hooks ?? 0} enabled hook${ownSetup?.hooks === 1 ? '' : 's'}, ${ownSetup?.plugins ?? 0} enabled plugin${ownSetup?.plugins === 1 ? '' : 's'}, ${ownSetup?.skills ?? 0} enabled skill${ownSetup?.skills === 1 ? '' : 's'}, ${ownSetup?.callableApps ?? 0} callable app${ownSetup?.callableApps === 1 ? '' : 's'} and its own features, notify command, login shell and subagents`, ...(vaultDir ? [`You let your agents change your notes (${vaultDir}): it is told so, and what changes in your notes while its turn runs is listed in Memory review after the turn, with an undo; a change is said to be its own only where its file-change items named the note`] : []), 'A command, file-change or permissions approval it still sends is declined (nothing granted) and Codex\'s own approval for one tool call of any of your MCP servers (codex_approval_kind mcp_tool_call) is answered with a one-time yes (never "always"), each recorded in Runtime activity; any other yes or no a server asks, a form needing your input or a page to open comes to you (identity checks and secret fields are refused)', 'A model substitution by the provider is accepted: the turn goes on, and the model that ran is recorded on this policy in place of the requested one', 'What this Codex offers (its own schema, against what the adapter uses), the account route, model provider, model and native thread are checked before input as for every Codex turn'],
          limitations: [spec.contextServer ? 'The selected read-only OS context bridge is added beside your own MCP servers.' : 'No context MCP helpers are added.', 'Unconfined: its commands can read, write and reach the network anywhere your Windows account can; nothing is network-confined.', vaultDir ? 'In your vault folder its .obsidian, .git and .trash folders and files that are not notes are kept out only by the line it receives; a change there is not listed or undone by Lattice Aspect.' : 'It is told nothing of your notes, but nothing stops its commands from changing them, and a change there is not listed.', 'Your MCP servers, hooks, plugins, skills and apps run as you, as your own Codex runs them: what they do is not confined or reviewed by Lattice Aspect.', 'Whether Codex sends MCP approvals at all under approval policy never, or decides them itself, is not yet measured in a real turn; browser use, computer use and subagents, where your Codex has them on, run with its full access and nothing of theirs is checked by Lattice Aspect.', 'What its subagents run, change and say is recorded in Runtime activity under each subagent when Codex sends it on this agent\'s connection (not yet measured in a real turn); their requests are refused, and a note a subagent changes is listed as this agent\'s change through a subagent.', ...(bridge ? [bridgeNote(bridge.name)] : []), ...(unread ? [unread] : []), 'Runtime-loaded instructions and administrator routing settings are only partially observable; account metadata is not endpoint attestation.', 'Trusted is exercised against a stand-in only: no real Trusted Codex turn has been run yet.'],
          observedAt: new Date().toISOString(), verified: 'documented' } : undefined;
        const effective: EffectivePolicy = fullAccess ?? (restricted ? { requested: spec.config.policy, version: `${codexCapabilityVersion(version)}+project-restricted`, runtime: { model: result.model, modelProvider: result.modelProvider, accountRoute: this.route!.account, access: 'restricted', windowsSandbox: 'mxc', permissionProfile: RESTRICTED_PROFILE, runtimeWorkspaceRoots: result.runtimeWorkspaceRoots ?? [spec.cwd], approvalPolicy: result.approvalPolicy, readOnlyLocations: restricted.read, ...(restricted.writeTo?.length ? { writableLocations: restricted.writeTo } : {}), tools: [...(restricted.node ? ['node'] : []), ...(restricted.git ? ['git'] : [])], accessContract: spec.config.accessContract ?? 1, network: netOn ? 'on' : 'off', ...(spec.network?.granted ? { networkGrant: spec.network.grantId ?? true } : {}), webSearch: netOn ? 'live' : 'disabled', ...(hostTools.length ? { hostTools: hostTools.map(t => t.name) } : {}), ...(leaveOn.length ? { mcpServers } : {}), ...(grants.length ? { grants } : {}), ...(bridge ? { toolBridge: bridge.name } : {}), ...featureRecord }, enforcement: ['Codex AppContainer sandbox (MXC) with the project-only permission profile, confirmed by the runtime before input', `${restricted.write ? 'Reads and writes' : 'Reads only (no writes)'}: ${spec.cwd}${restricted.write && restricted.writeTo?.length ? ` and ${restricted.writeTo.join(', ')}` : ''}${restricted.deny?.length ? ` (excluding ${restricted.deny.join(', ')})` : ''} plus platform files; network ${netOn ? 'on (any destination; this PC\'s self-test reached example.com and still refused a sibling folder)' : 'disabled'}`, ...(restricted.node && restricted.toolchain ? [`Read only, approved toolchain: Node ${restricted.toolchain.version ?? ''} at ${restricted.toolchain.dir}; this PC's self-test ran a disposable project's npm test inside the container and still refused a sibling folder`] : []), ...(restricted.git ? ['Git: read-only status, diff, log and show answered by Lattice Aspect on the host for this folder only (no git process runs in the container)'] : []), 'Host self-test on this PC refused a read and a write outside the folder', 'Only confined per-turn filesystem grants; arbitrary escalation refused', 'Each runtime runs in its own Windows job: after a completed turn Lattice Aspect ends only this runtime\'s abandoned Codex file helpers and records them'], limitations: ['PowerShell starts without a usable location inside the container; the agent is told to set one (a PSDrive on its folder) before relative paths work.', ...(restricted.node ? ['Node runs with --preserve-symlinks because the container cannot read the drive root; symlinked package layouts (pnpm, workspaces) can resolve differently. npm runs as npm.cmd.'] : ['No Node toolchain is granted: Node and npm cannot run their tests here.']), restricted.git ? 'git cannot run inside the container; only the four read-only host Git tools are available.' : 'git cannot run inside the container and no Git tools are enabled.', 'Deleting files from the shell is refused inside the container; the patch tool can delete files.', 'Codex itself, outside the container, reads its configuration and AGENTS.md instructions.', ...(granted.length ? [`The MCP servers you named (${granted.join(', ')}) run from your Codex configuration as you, outside its sandbox: their tools are not confined by its filesystem or network settings. Their approval and input requests come to you.`] : []), ...(backend.mcp.length ? [`Browser and computer use run in Codex's ${backend.mcp.join(', ')} runtime as you, outside its sandbox and these path and network settings. Every js call asks you first and shows its code; nothing is remembered.`] : []), ...(bridge ? [bridgeNote(bridge.name)] : []), ...featureNotes, ...(unread ? [unread] : []), 'Runtime-loaded instructions and administrator routing settings are only partially observable; account metadata is not endpoint attestation.'], observedAt: new Date().toISOString(), verified: 'documented' } : { requested: spec.config.policy, version: codexCapabilityVersion(version), runtime: { model: result.model, modelProvider: result.modelProvider, accountRoute: this.route!.account, sandbox: result.sandbox, approvalPolicy: result.approvalPolicy, access: 'standard', network: netOn ? 'on' : 'off', ...(spec.network?.granted ? { networkGrant: spec.network.grantId ?? true } : {}), webSearch: netOn ? 'live' : 'disabled', ...(readNet ? { permissionProfile: STANDARD_READ_PROFILE } : {}), ...(writeTo.length ? { writableLocations: writeTo } : {}), ...(hostTools.length ? { hostTools: hostTools.map(t => t.name) } : {}), ...(leaveOn.length ? { mcpServers } : {}), ...(grants.length ? { grants } : {}), ...(bridge ? { toolBridge: bridge.name } : {}), ...(this.trial?.windowsSandbox ? { windowsSandbox: this.trial.windowsSandbox } : this.subscription ? { windowsSandbox: 'unelevated' } : {}), ...featureRecord }, enforcement: ['Provider filesystem sandbox', ...(vaultDir ? [`Your notes vault (${vaultDir}) is one of its writable roots: Trusted, and you let your agents change your notes; what it changes in your notes is listed in Memory review after the turn, with an undo`] : []), netOn ? 'Runtime reports tool-network access enabled (any destination)' : 'Runtime reports tool-network access disabled (not enforced for every program on Windows: see limitations)', 'Only confined per-turn filesystem grants; arbitrary escalation refused', `What Codex ${version} offers checked against what the adapter uses (its own schema), the execution features this mode requires off read back off, and the account route checked before input`], limitations: [spec.contextServer ? 'Only the selected read-only OS context bridge is enabled through transient MCP overrides.' : 'No context MCP helpers are enabled.', ...(vaultDir ? ['Codex\'s sandbox lets it write anywhere in the vault folder: its .obsidian, .git and .trash folders and files that are not notes are kept out only by the line it receives, and a change there is not listed or undone by Lattice Aspect.'] : []), ...(grants.includes('subagents') ? ['What its subagents (granted) run, change and say is recorded in Runtime activity under each subagent when Codex sends it on this agent\'s connection (not yet measured in a real turn); their requests are refused.'] : []), ...(this.trial?.windowsSandbox === 'unelevated' ? ['The non-admin Windows sandbox has weaker network isolation and limited denied-read protection; this is not a firewall guarantee.', 'Host-managed policy and system/network layers remain uninspected for this limited pilot.'] : this.subscription ? ['The non-admin Windows sandbox has weaker network isolation and limited denied-read protection; this is not a firewall guarantee.', ...(netOn ? ['With network on, Node-based tools reach https destinations; Windows TLS tools (curl.exe, PowerShell web requests) fail under its restricted token (measured on this PC 2026-10-11).'] : []), `Your own Codex settings stay in place underneath these session overrides; their MCP servers${granted.length ? ' (except those you named for this agent)' : ''}, plugins, skills and hooks are switched off for this session only.`] : ['Windows sandbox enforcement requires real-provider acceptance.']), ...(granted.length ? [`The MCP servers you named (${granted.join(', ')}) run from your Codex configuration as you, outside its sandbox: their tools are not confined by its filesystem or network settings. Their approval and input requests come to you.`] : []), ...(backend.mcp.length ? [`Browser and computer use run in Codex's ${backend.mcp.join(', ')} runtime as you, outside its sandbox and these path and network settings. Every js call asks you first and shows its code; nothing is remembered.`] : []), ...(bridge ? [bridgeNote(bridge.name)] : []), ...featureNotes, ...(unread ? [unread] : []), 'Runtime-loaded instructions and administrator routing settings are only partially observable; account metadata is not endpoint attestation.'], observedAt: new Date().toISOString(), verified: 'documented' });
        // what this turn left out (mcp-reach): by name and address as shown, beside the servers it ran with
        if (leftOut.length) effective.runtime = { ...(effective.runtime ?? {}), mcpLeftOut: (spec.mcpLeftOut ?? []).filter(x => leftOut.includes(x.name)).map(x => ({ name: x.name, endpoint: x.endpoint, why: 'nothing listening at its local address' })) };
        bound = effective;
        sink.binding(threadId!, effective);
        if (finished) return;
        // the thread's listing beside the turn (mcp-reach, 2026-11-14): the servers it ran with and their count into the record,
        // a server that failed into the activity in the same words as its start-up lines, and its time onto the stage times
        if (besideOpen) {
          try { sink.mcpWait?.({ from: threadListing.from || Date.now(), to: threadListing.from || Date.now(), servers: [], beside: 'asked' }); } catch { /* observation only */ }
          void scopedAsked.then((listed: any) => {
            if (finished) return;
            if (!Array.isArray(listed?.data) || listed.nextCursor) { sink.event({ kind: 'diagnostic', text: 'Codex did not list this thread\'s MCP servers in full beside the turn, so its record does not name them.' }); return; }
            const ran = listed.data.filter((m: any) => typeof m?.name === 'string' && m.name !== TOOL_BRIDGE_NAME && m.name !== 'agentic_context' && !leftOut.includes(m.name)).slice(0, 100).map((m: any) => ({ name: String(m.name).slice(0, 128), status: String(m.runtimeStatus ?? 'not reported').slice(0, 40) }));
            // a failure its own start-up lines said already is not said again
            const failed = listed.data.filter((m: any) => typeof m?.name === 'string' && !leftOut.includes(m.name) && (m.runtimeStatus === 'failed' || typeof m.toolsError === 'string' && m.toolsError) && starts.get(m.name)?.state !== 'failed');
            if (bound) { const own = (bound.runtime as Record<string, any> | undefined)?.ownSetup; bound = { ...bound, runtime: { ...(bound.runtime ?? {}), ...(ran.length ? { mcpServers: ran } : {}), ...(own ? { ownSetup: { ...own, mcpServers: ran.length } } : {}) }, enforcement: bound.enforcement.map(line => line.replace(MCP_BESIDE_WORDS, `${ran.length} MCP server${ran.length === 1 ? '' : 's'}`)), observedAt: new Date().toISOString() }; sink.binding(thread, bound); }
            if (failed.length) sink.event({ kind: 'diagnostic', text: `Codex's MCP servers: ${failed.map((m: any) => `${String(m.name).slice(0, 128)} failed${typeof m.toolsError === 'string' && m.toolsError ? ` (${shownCodexText(m.toolsError)})` : ''}`).join('; ')}.` });
            try { sink.mcpWait?.({ from: threadListing.from, to: threadListing.to, servers: failed.slice(0, MCP_WAIT_NAMED).map((m: any) => ({ name: String(m.name), ms: threadListing.to - threadListing.from, failed: true })), beside: 'listed' }); } catch { /* observation only */ }
          }, (error: unknown) => { if (!finished) sink.event({ kind: 'diagnostic', text: `Codex could not list this thread's MCP servers beside the turn (${shownCodexText(String((error as Error)?.message ?? error))}), so its record does not name them.` }); });
        }
        // the start-up of its MCP servers said, and its waits on them timed, before the runtime is ready (mcp-reach): a listing
        // beside the turn held nothing, and a wait for its context helper alone names only that one
        sayStarts(); mcpWaitOf(listing, inventory, false);
        if (!besideOpen) mcpWaitOf(threadListing, scopedInventory, true); else if (contextListing.from) mcpWaitOf(contextListing, scopedInventory, true, ['agentic_context']);
        sink.stage?.('ready');
        await rpc.verify();
        await sink.beforeSubmit?.();
        if (finished) return;
        // the message is read once the checks before input have passed (package C: a runtime started ahead of its send is given
        // its text there; for a turn started at its send nothing changes, its text is the one it started with)
        const text = [spec.context?.text, spec.text].filter(Boolean).join('\n\n');
        const pictures = [...(spec.images ?? []), ...(modelImages ? (spec.attachmentImages ?? []).map(i => i.path) : [])].slice(0, 4);
        const input = [{ type: 'text', text, text_elements: [] }, ...pictures.map((image) => ({ type: 'localImage', path: image }))];
        await rpc.request('turn/start', { threadId, input, clientUserMessageId: spec.actionId, ...(spec.config.effort ? { effort: spec.config.effort } : {}) }, 30_000, () => { sink.stage?.('submission-begun'); submitted = true; }, started => {
          if (typeof started.turn?.id !== 'string' || !started.turn.id) throw coded('Native turn acknowledgement missing.', 'UNKNOWN');
          turnId = started.turn.id; sink.acknowledged(turnId!); sink.stage?.('acknowledged');
          // what ran: the release this Codex reported, recorded in one place (codex-contract.ts codexVersionRan), and in the
          // record of versions seen with this turn's sink (the first-turn notice, Health, the catalog, System)
          codexVersionRan(version, this.binary);
          reportRuntimeVersion(sink, { runtime: 'codex', binary: programOf(this.binary), version, checks: contract ? codexCheckResult(contract.gaps) : { result: 'unchecked', unread: ['its schema check was not kept'] } });
          for (const message of early.splice(0)) rpc.onMessage?.(message); earlyBytes = 0;
        });
      } catch (error) {
        const e = error as Error & { code?: string };
        finish({ state: !submitted || e.code === 'PROVIDER_REFUSED' ? 'failed' : 'unknown', error: e.message });
      }
    })();
    return { generation: rpc.generation, done, interrupt: async () => {
      if (!submitted) { finish({ state: 'failed', error: 'Cancelled before submission.' }); await rpc.close(); return 'Cancelled before input submission.'; }
      if (!threadId || !turnId || finished) throw coded('No owned native turn is available to interrupt.', 'CONFLICT');
      await rpc.request('turn/interrupt', { threadId, turnId });
      return 'Codex acknowledged the interrupt request; turn completion is observed separately.';
    }, close: () => rpc.close(), exited: rpc.exited, cleanupCause: () => rpc.cleanupCause(), endOwned: () => rpc.endOwned(), tree: () => rpc.tree(), endMember: (member, helperOnly) => rpc.endMember(member, helperOnly) };
  }
}
