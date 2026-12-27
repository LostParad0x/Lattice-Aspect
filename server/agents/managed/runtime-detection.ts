import type { Context, Hono } from 'hono';
import type { AppContext } from '../../app.js';
import { fail } from '../../lib/http.js';
import { runCliOffThread } from '../../providers/cli-thread.js';
import { directNativeBinaryProblem, readWindowsPathNowAsync, resolveBinaryAsync, type CliResult, type ResolvedBinary } from '../../providers/common.js';
import { defaultGrokBinary } from './crew-binaries.js';
import { defaultHermesBinary } from './hermes-binary.js';
import { runtimeDeclarations, versionVerdict } from './runtime-contract.js';
import { SIGN_IN_PARSERS, type SignInAnswer } from './sign-in-probes.js';
import { claudeAskEnvironment, claudeSubscriptionProbeEnvironment, validateClaudeRuntimeProfile } from './claude-preflight.js';
import { pinRuntimeBinary, type RuntimePin } from './binary-identity.js';
import type { RuntimeDeclaration, RuntimeDetectionReport, RuntimeStatus } from '../../../shared/runtime-contract.js';
import type { RuntimeKey } from '../../../shared/runtimes.js';

/**
 * Detection and sign-in (upgrade plan 3.2, 2026-11-10): for each runtime the contract declares, find its program with the
 * existing resolvers, read its version, compare it with what the adapter accepts, and ask the tool itself whether it is
 * signed in when the declaration names a safe read-only probe. A runtime with no probe is unknown and nothing is run for
 * its sign-in. A credential file is never opened, and its existing proves nothing.
 *
 * Bounds: every command runs on a worker thread (providers/cli-thread.ts) so the service's thread never waits on a spawn,
 * one command at a time across the service, each ended at ten seconds. The answer is kept five minutes. It runs only when
 * asked: the page reads it when System › Runtimes opens and asks afresh on Check again. Nothing polls it.
 *
 * Only the state, the method the tool names and the command asked are kept. A probe's output (an email, an organization,
 * Codex's masked key) is matched and dropped, never logged or stored.
 */

export const PROBE_TIMEOUT_MS = 10_000;
export const DETECTION_KEEP_MS = 5 * 60_000;

/** Where a runtime's program is: a binary to run, or for a model server whether one is configured. */
export interface Located { bin?: ResolvedBinary; installed?: boolean; where?: string; localServerState?: RuntimeStatus['localServerState'] }

export interface DetectorDeps {
  /** `fresh` is set for a person’s Check again / Try again action, which must bypass stale PATH lookup misses. */
  locate(key: RuntimeKey, options?: { fresh: boolean; windowsPath?: readonly string[] }): Promise<Located>;
  /** The two current Windows registry PATH values, read once off-thread before a scan and shared by every runtime lookup. */
  windowsPath?(): Promise<readonly string[]>;
  /** Runs one read-only command to completion under the limit. Default: runCliOffThread. */
  run?(bin: ResolvedBinary, args: string[], timeoutMs: number, env?: NodeJS.ProcessEnv): Promise<CliResult>;
  /** The environment for a runtime's read-only probe. Only Claude needs its subscription-turn profile. */
  probeEnvironment?(key: RuntimeKey, bin: ResolvedBinary): ProbeEnvironment | undefined | Promise<ProbeEnvironment | undefined>;
  declarations?: () => RuntimeDeclaration[];
  timeoutMs?: number;
  keepMs?: number;
  now?: () => number;
}

/** An optional pre-run assertion binds a configured private profile to the same executable immediately before each probe. */
export interface ProbeEnvironment { env: NodeJS.ProcessEnv; assert?: RuntimePin }

const firstLine = (s: string) => s.trim().split(/\r?\n/)[0]?.trim().slice(0, 80) || undefined;
const whereOf = (bin: ResolvedBinary) => (bin.prefixArgs?.length ? (bin.identityFiles?.[0] ?? bin.prefixArgs[0]!) : bin.path);

export class RuntimeDetector {
  private kept?: { at: number; report: RuntimeDetectionReport };
  /** A one-runtime guarded check (such as account selection), kept without pretending the whole report was refreshed. */
  private readonly recent = new Map<RuntimeKey, RuntimeStatus>();
  private inFlight?: Promise<RuntimeDetectionReport>;
  private inFlightFresh = false;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly run: NonNullable<DetectorDeps['run']>;
  private readonly timeoutMs: number;
  private readonly keepMs: number;
  private readonly now: () => number;

  constructor(private readonly deps: DetectorDeps) {
    this.run = deps.run ?? ((bin, args, timeoutMs, env) => runCliOffThread(bin, args, { timeoutMs, ...(env ? { env } : {}) }));
    this.timeoutMs = deps.timeoutMs ?? PROBE_TIMEOUT_MS;
    this.keepMs = deps.keepMs ?? DETECTION_KEEP_MS;
    this.now = deps.now ?? Date.now;
  }

  /** The kept answer while it is fresh, else a new detection. What the page reads when the section opens. */
  read(): Promise<RuntimeDetectionReport> {
    const k = this.kept;
    if (k && this.now() - k.at < this.keepMs) return this.withServers(k);
    return this.detect();
  }

  /**
   * A kept answer with each model server over HTTP read again (2026-11-23, list 3 real use: Home said no AI tool was found
   * while a local model the one-press card had set up was running and an agent was on it). Reading one runs nothing, so it
   * is never kept stale for the five minutes a program's probes are.
   */
  private async withServers(k: { at: number; report: RuntimeDetectionReport }): Promise<RuntimeDetectionReport> {
    const servers = (this.deps.declarations ?? runtimeDeclarations)().filter((d) => !d.program);
    if (!servers.length) return k.report;
    const fresh = await Promise.all(servers.map((d) => this.status(d)));
    const report = { ...k.report, runtimes: k.report.runtimes.map((r) => fresh.find((f) => f.key === r.key) ?? r) };
    this.kept = { at: k.at, report };
    return report;
  }

  /** A program was just updated: the next read looks again; what was last known stays known until then. */
  forget(): void { if (this.kept) this.kept = { ...this.kept, at: Number.NEGATIVE_INFINITY }; }

  /** The last answer this start has, fresh or not, without running anything; undefined before the first detection. */
  lastKnown(): RuntimeDetectionReport | undefined {
    return this.kept?.report;
  }

  /** The most recent known status for one runtime, including a narrowly scoped guarded check; never runs a command. */
  lastKnownRuntime(key: RuntimeKey): RuntimeStatus | undefined {
    return this.recent.get(key) ?? this.kept?.report.runtimes.find((status) => status.key === key);
  }

  /** Check again: a new detection, whatever is kept. A refresh arriving behind a non-fresh read runs after it, so it
   * never inherits an earlier process PATH lookup. */
  checkAgain(): Promise<RuntimeDetectionReport> {
    return this.detect(true);
  }

  /**
   * One fresh runtime status for an explicit, guarded action. It shares the detector's single-command queue and bounds,
   * but does not turn an account chooser click into a probe of every installed runtime or alter the page's cached report.
   */
  async checkRuntime(key: RuntimeKey): Promise<RuntimeStatus> {
    const declaration = (this.deps.declarations ?? runtimeDeclarations)().find((entry) => entry.key === key);
    if (!declaration) throw new Error(`No runtime declaration for ${key}.`);
    const windowsPath = await this.deps.windowsPath?.().catch(() => undefined);
    const status = await this.status(declaration, true, windowsPath);
    this.recent.set(key, status);
    return status;
  }

  private detect(fresh = false): Promise<RuntimeDetectionReport> {
    if (this.inFlight) return !fresh || this.inFlightFresh ? this.inFlight : this.inFlight.then(() => this.detect(true));
    this.inFlightFresh = fresh;
    const running = this.build(fresh).finally(() => {
      if (this.inFlight === running) { this.inFlight = undefined; this.inFlightFresh = false; }
    });
    this.inFlight = running;
    return running;
  }

  private async build(fresh: boolean): Promise<RuntimeDetectionReport> {
    const windowsPath = await this.deps.windowsPath?.().catch(() => undefined);
    const runtimes: RuntimeStatus[] = [];
    for (const decl of (this.deps.declarations ?? runtimeDeclarations)()) {
      const status = await this.status(decl, fresh, windowsPath);
      // A later guarded one-runtime check is newer evidence. Do not overwrite it at the end of this longer full scan.
      this.recent.set(status.key, status);
      runtimes.push(status);
    }
    const at = this.now();
    const report: RuntimeDetectionReport = { checkedAt: new Date(at).toISOString(), freshUntil: new Date(at + this.keepMs).toISOString(), runtimes };
    this.kept = { at, report };
    return report;
  }

  /** One command at a time, each under the limit; a failure does not hold up the next. */
  private one(bin: ResolvedBinary, args: string[], probe?: ProbeEnvironment): Promise<CliResult> {
    const next = this.queue.then(() => { probe?.assert?.(); return this.run(bin, args, this.timeoutMs, probe?.env); });
    this.queue = next.catch(() => undefined);
    return next.catch((error: Error): CliResult => ({ ok: false, code: null, stdout: '', stderr: error.message, timedOut: false, command: args.join(' ') }));
  }

  private async status(decl: RuntimeDeclaration, fresh = false, windowsPath?: readonly string[]): Promise<RuntimeStatus> {
    const base = { key: decl.key, label: decl.label, accepts: decl.accepts, ...(decl.signIn.command ? { signInCommand: decl.signIn.command } : {}) };
    const at = () => new Date(this.now()).toISOString();
    const located = await this.deps.locate(decl.key, { fresh, ...(windowsPath ? { windowsPath } : {}) }).catch((): Located => ({}));
    if (!decl.program) {
      // a model server over HTTP: nothing to find, nothing to sign in to
      return { ...base, installed: !!located.installed, ...(located.localServerState ? { localServerState: located.localServerState } : {}), ...(located.where ? { where: located.where } : {}), signedIn: 'not-needed', reason: decl.signIn.noProbe ?? 'Nothing to sign in to.', checkedAt: at() };
    }
    const bin = located.bin;
    if (!bin) return { ...base, installed: false, where: located.where ?? `${decl.program} was not found on this PC.`, signedIn: 'unknown', reason: `${decl.label} was not found on this PC. Install it, then select Check again. Nothing was asked.`, checkedAt: at() };
    const where = whereOf(bin);
    const nativeProblem = decl.key === 'opencode' ? directNativeBinaryProblem(bin, 'OpenCode') : undefined;
    if (nativeProblem || bin.unavailableReason || bin.needsShell) {
      const why = nativeProblem ?? bin.unavailableReason ?? 'It is a command wrapper (.cmd or .bat) that Lattice Aspect does not start; select its executable.';
      return { ...base, installed: true, where, signedIn: 'unknown', reason: `Found, but Lattice Aspect could not start it. ${why} Nothing was asked.`, checkedAt: at() };
    }
    let version: string | undefined;
    // Claude Code's auth status is meaningful only in the restricted subscription environment a turn receives. Other
    // runtimes retain the normal detector environment and the same bounded worker path.
    let probeEnvironment: ProbeEnvironment | undefined;
    try { probeEnvironment = await this.deps.probeEnvironment?.(decl.key, bin); }
    catch {
      return { ...base, installed: true, where, signedIn: 'unknown', reason: 'The selected Claude runtime profile could not be verified, so nothing was asked.', checkedAt: at() };
    }
    if (decl.versionArgs) {
      const r = await this.one(bin, decl.versionArgs, probeEnvironment);
      version = r.ok ? firstLine(r.stdout) : undefined;
    }
    const verdict = version ? versionVerdict(decl.key, version) : undefined;
    const probe = decl.signIn.probe;
    let answer: SignInAnswer;
    if (probe) answer = SIGN_IN_PARSERS[probe.kind](await this.one(bin, probe.args, probeEnvironment));
    else answer = { signedIn: 'unknown', reason: `No safe way to ask: ${decl.signIn.noProbe ?? 'it has no status command.'}` };
    return {
      ...base, installed: true, where,
      ...(version ? { version, versionAccepted: verdict ? verdict.accepted : true, versionNewer: verdict?.newer ?? false } : {}),
      signedIn: answer.signedIn, reason: answer.reason, ...(answer.method ? { method: answer.method } : {}), ...(answer.subscriptionType ? { subscriptionType: answer.subscriptionType } : {}), ...(answer.apiProvider ? { apiProvider: answer.apiProvider } : {}), ...(answer.reportedPlan ? { reportedPlan: answer.reportedPlan } : {}),
      ...(probe ? { probe: `${decl.program} ${probe.args.join(' ')}` } : {}),
      checkedAt: at(),
    };
  }
}

/** Where each runtime's program is, from Agentic OS's configuration, by the resolvers a turn uses. */
export function locateFromConfig(ctx: Pick<AppContext, 'config'> & Partial<Pick<AppContext, 'localProfiles'>>): DetectorDeps['locate'] {
  const found = (bin: ResolvedBinary | undefined): Located => (bin ? { bin } : {});
  return async (key, options) => {
    const p = ctx.config.providers;
    const lookup = { fresh: options?.fresh ?? false, ...(options?.windowsPath ? { windowsPath: options.windowsPath } : {}) };
    switch (key) {
      case 'claude': return found(await resolveBinaryAsync(p.claudeBinary, lookup));
      case 'codex': return found(await resolveBinaryAsync(p.codexBinary, lookup));
      case 'opencode': return found(await resolveBinaryAsync(p.opencodeBinary ?? 'opencode', lookup));
      case 'antigravity': return found(await resolveBinaryAsync(p.antigravityBinary ?? 'agy', lookup));
      case 'grok': return found(await resolveBinaryAsync(p.grokBinary ?? defaultGrokBinary(), lookup));
      case 'cursor': return {};
      case 'local-hermes': return found(await resolveBinaryAsync(p.hermesBinary ?? defaultHermesBinary(), lookup));
      case 'local-strata': {
        // a configured endpoint, or a model server set up in Local models (a launch profile of llama.cpp, 2026-11-23: the
        // one-press card's own servers were not counted, so Home said no AI tool was found while one ran)
        const n = ctx.config.local?.endpoints?.length ?? 0;
        const own = (ctx.localProfiles?.report().profiles ?? []).filter((v) => v.profile.backend === 'llama-cpp' && v.startable);
        const up = own.filter((v) => v.state === 'running' || v.state === 'linked').length;
        const parts = [...(n ? [`${n} model server${n === 1 ? '' : 's'} configured (whether one is running is not checked here)`] : []), ...(own.length ? [`${own.length} set up in Local models, ${up} running`] : [])];
        if (!parts.length) return { installed: false, where: 'No local model server is configured.' };
        return { installed: true, where: parts.join('; '), localServerState: up ? 'running' : n ? 'configured' : 'not-running' };
      }
    }
  };
}

const detectors = new WeakMap<object, RuntimeDetector>();
/** The service's one detector (one command at a time across it). */
export function runtimeDetector(ctx: Pick<AppContext, 'config'> & Partial<Pick<AppContext, 'localProfiles'>>): RuntimeDetector {
  let d = detectors.get(ctx);
  if (!d) detectors.set(ctx, (d = new RuntimeDetector({
    locate: locateFromConfig(ctx),
    windowsPath: readWindowsPathNowAsync,
    probeEnvironment: async (key, bin) => {
      if (key !== 'claude') return undefined;
      const profile = ctx.config.providers.claudeProfile;
      if (profile) validateClaudeRuntimeProfile(profile);
      const env = claudeAskEnvironment(bin, claudeSubscriptionProbeEnvironment(process.env, profile));
      return profile?.executableSha256 ? { env, assert: await pinRuntimeBinary(bin, profile.executableSha256) } : { env };
    },
  })));
  return d;
}

/**
 * GET /api/runtimes/contract: every runtime's declaration (nothing runs). GET /api/runtimes/detection: the kept answer,
 * or a new one when none is fresh (the page reads it when System › Runtimes opens). POST /api/runtimes/detection/check:
 * Check again; as a change it holds the page key (originGuard in server/app.ts), so only the app's own page can make the
 * service run the probes on demand.
 */
export function registerRuntimeDetectionRoutes(api: Hono, ctx: AppContext): void {
  api.get('/runtimes/contract', (c: Context) => c.json({ runtimes: runtimeDeclarations() }));
  api.get('/runtimes/detection', async (c: Context) => { try { return c.json(await runtimeDetector(ctx).read()); } catch (error) { return fail(c, error); } });
  api.post('/runtimes/detection/check', async (c: Context) => { try {
    const report = await runtimeDetector(ctx).checkAgain();
    ctx.agents.managed?.invalidateCatalogs();
    return c.json(report);
  } catch (error) { return fail(c, error); } });
}
