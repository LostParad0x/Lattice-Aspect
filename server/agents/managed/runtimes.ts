import { spawn } from 'node:child_process';
import type { Context, Hono } from 'hono';
import type { AppContext } from '../../app.js';
import { fail } from '../../lib/http.js';
import { directNativeBinaryProblem, resolveBinary, spawnArgs, type ResolvedBinary } from '../../providers/common.js';
import { antigravityPaths, nebulaRules, type AntigravityPaths } from './antigravity-settings.js';
import { claudeSdkBuild, selectClaudeBinary } from './claude-preflight.js';
import { runtimeEnvironment } from './runtime-environment.js';
import { runtimeVersions } from './runtime-versions.js';
import { WRAPPER_NOT_ASKED } from './version-probe.js';
import { localRuntimeOf } from '../../../shared/local-runtimes.js';
import { RUNTIME_KEYS, runtimeKey, type RealTurn, type RuntimeKey, type RuntimeRow, type RuntimeVersionSeen, type RuntimesReport } from '../../../shared/runtimes.js';
import type { ManagedSession } from '../../../shared/unified.js';

/**
 * System › Runtimes (wave 5 P3, 2026-11-05): each managed runtime's found version, what its adapter checks (in place of a
 * pin since 2026-11-11), the releases seen running here, Nebula's rules state and the latest real turn Agentic OS's own
 * records hold. Read only: the one thing that changes anything is Nebula's rules button, which posts to the existing
 * /api/managed/antigravity/rules.
 *
 * A real turn is one the runtime itself confirmed: its adapter reports the session's effective policy (its init event or
 * equivalent) only after a real process answered, and the service keeps that on the agent (`session.effective`), archived
 * agents included. Tests and the stand-in run on their own data folders, so the record in the owner’s data folder is his own.
 * Nothing extra is written: the record already exists for every turn since managed agents did, so turns from before this
 * list was built count too. A deleted agent takes its record with it, so "none recorded" never claims none ran.
 */

/**
 * What each adapter checks in place of a pin (the owner, 2026-11-11; no
 * runtime has a pin since then, Codex since 2026-11-10): any release runs when what it says it offers covers what a turn
 * uses, and what it reports back confirms the turn.
 */
export const RUNTIME_CHECKS: Partial<Record<RuntimeKey, string>> = {
  codex: 'Any version. Before each reply, the app checks that this version understands every request and message the reply uses, and reads back its account, model and settings',
  claude: `Any version. Agents run the Claude Code installed on this PC. The app checks it accepts the options each reply uses, and confirms its permissions before and after your message. If Claude Code isn't installed, or the app can't run the installed one, the copy built into the app (${claudeSdkBuild().claudeCode ?? 'its own'}, SDK ${claudeSdkBuild().sdk ?? 'unknown'}) is used instead, and the reply says so`,
  grok: 'Any version. The app checks it accepts the options each reply uses, and reads back its connection and mode every reply',
  antigravity: 'Any version. The app checks it accepts the options each reply uses, and reads back its conversation, folder and permission mode every reply',
  opencode: 'Any version, as long as it\'s the native program itself. Before your message, the app reads back its connection, that it really is OpenCode, and its model and effort',
  'local-hermes': 'Any version. The app reads back its connection, name and mode every reply',
};

/** The latest confirmed turn per runtime, from the agents' own records (archived ones included). */
export function realTurns(sessions: ReadonlyArray<Pick<ManagedSession, 'provider' | 'config' | 'binding' | 'effective'>>): Partial<Record<RuntimeKey, RealTurn>> {
  const out: Partial<Record<RuntimeKey, RealTurn>> = {};
  for (const s of sessions) {
    const at = s.effective?.observedAt;
    if (!s.binding.nativeId || !at || Number.isNaN(Date.parse(at))) continue;
    const key = runtimeKey(s.provider, s.provider === 'local' ? localRuntimeOf(s.config) : undefined), prev = out[key];
    out[key] = !prev ? { at, agents: 1, version: s.effective!.version } : at > prev.at ? { at, agents: prev.agents + 1, version: s.effective!.version } : { ...prev, agents: prev.agents + 1 };
  }
  return out;
}

const VERSION_TIMEOUT_MS = 10_000, VERSION_CACHE_MS = 5 * 60_000;
/** One `--version`, bounded: a hard timeout that ends it, output capped, never a turn. What it printed on stdout, or on
 * stderr when stdout is empty (review of 2026-11-11). A command wrapper (.cmd or .bat not unwrapped), whose children a time
 * limit cannot end, is not started (runCli refuses it the same way). */
export function askVersion(bin: ResolvedBinary, timeoutMs = VERSION_TIMEOUT_MS): Promise<string | undefined> {
  if (bin.needsShell) return Promise.resolve(undefined);
  return new Promise(resolve => {
    let out = '', err = '', done = false;
    const end = (v: string | undefined) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } };
    let child: ReturnType<typeof spawn>;
    try { const sp = spawnArgs(bin, ['--version']); child = spawn(sp.file, sp.argv, { env: runtimeEnvironment(process.env), shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch { resolve(undefined); return; }
    const timer = setTimeout(() => { try { child.kill(); } catch { /* already gone */ } end(undefined); }, timeoutMs);
    child.stdout?.on('data', (d: Buffer) => { if (out.length < 400) out += d.toString('utf8'); });
    child.stderr?.on('data', (d: Buffer) => { if (err.length < 400) err += d.toString('utf8'); });
    child.on('error', () => end(undefined));
    child.on('close', code => end(code === 0 ? (out.trim() ? out : err).trim().split(/\r?\n/)[0]?.slice(0, 80) || undefined : undefined));
  });
}

/** How long a turn that moved to the bundled Claude build stays said in System and Health. */
export const FALLBACK_SHOWN_MS = 7 * 24 * 3_600_000;
/**
 * Which Claude Code managed agents run (2026-11-11): the installed one (the version shown is its own), the Agent SDK's
 * bundled build when none is installed, and, when its last turn could not drive the installed one, that turn's fallback.
 */
export function claudeNote(installed: boolean, seen: readonly RuntimeVersionSeen[], now = Date.now(), skipped?: string, problem?: string): string {
  if (problem) return problem;
  const sdk = claudeSdkBuild(), bundled = `${sdk.claudeCode ?? 'its own build'}, with SDK ${sdk.sdk ?? 'unknown'}`;
  const fell = seen.find(v => v.fallback && now - Date.parse(v.fallback.at) < FALLBACK_SHOWN_MS);
  const base = installed && skipped ? `Agents use the copy of Claude Code built into the app (${bundled}), not this one: ${skipped}.` : installed ? `Agents use this Claude Code. If the app can't run it, a reply switches to the copy built into the app (${bundled}) and says so.` : `Claude Code isn't installed, so agents use the copy built into the app (${bundled}).`;
  return fell ? `${base} Its turn ${new Date(fell.fallback!.at).toLocaleString()} could not drive ${fell.version} (${fell.fallback!.reason}) and ran on the bundled ${fell.fallback!.ranOn}.` : base;
}

interface Deps {
  sessions: () => ReadonlyArray<ManagedSession>;
  /** claude and codex: the registry's own (cached) discovery. */
  providerVersion: (p: 'claude' | 'codex') => Promise<{ available: boolean; version?: string } | undefined>;
  resolve: (p: 'grok' | 'antigravity' | 'opencode') => ResolvedBinary | undefined;
  hermesBinary?: string;
  localServers: number;
  paths?: AntigravityPaths;
  askVersion?: (bin: ResolvedBinary) => Promise<string | undefined>;
  /** The releases seen running here, newest first (runtime-versions.ts; data/runtime-versions.json). */
  versions?: (key: RuntimeKey) => RuntimeVersionSeen[];
  /** Why the installed Claude Code is not used for managed turns, when it is not (claudeSkipReason). */
  claudeSkipped?: () => string | undefined;
  /** Why an explicitly configured providers.claudeBinary cannot be used (fail-closed; no bundled fallback). */
  claudeProblem?: () => string | undefined;
}

/** The report. CLI versions are asked one at a time and kept five minutes (at most three processes,
 * each ended after ten seconds), so opening the panel again starts nothing. */
export function runtimesReporter(deps: Deps): () => Promise<RuntimesReport> {
  const cache = new Map<string, { at: number; version: string | undefined }>();
  const ask = deps.askVersion ?? askVersion;
  let inFlight: Promise<RuntimesReport> | undefined;
  const version = async (bin: ResolvedBinary): Promise<string | undefined> => {
    // keyed by the whole command: npm shims unwrap to the same node.exe with different scripts
    const key = [bin.path, ...(bin.prefixArgs ?? [])].join('\u0000');
    const hit = cache.get(key); if (hit && Date.now() - hit.at < VERSION_CACHE_MS) return hit.version;
    const v = await ask(bin); cache.set(key, { at: Date.now(), version: v }); return v;
  };
  const build = async (): Promise<RuntimesReport> => {
    const turns = realTurns(deps.sessions()), rows: RuntimeRow[] = [];
    for (const key of RUNTIME_KEYS) {
      const seen = deps.versions?.(key).slice(0, 5) ?? [];
      const base = { key, ...(RUNTIME_CHECKS[key] ? { checks: RUNTIME_CHECKS[key] } : {}), ...(seen.length ? { seen } : {}), realTurn: turns[key] };
      if (key === 'claude' || key === 'codex') {
        const st = await deps.providerVersion(key).catch(() => undefined);
        rows.push({
          ...base,
          provider: key,
          found: !!st?.available,
          ...(st?.version ? { version: st.version } : {}),
          ...(key === 'claude' ? (() => {
            const problem = deps.claudeProblem?.();
            const skipped = !problem && st?.available ? deps.claudeSkipped?.() : undefined;
            return { note: claudeNote(!!st?.available, seen, Date.now(), skipped, problem), ...(skipped ? { skipped } : {}), ...(problem ? { problem } : {}) };
          })() : {}),
        });
      } else if (key === 'grok' || key === 'antigravity' || key === 'opencode') {
        const bin = deps.resolve(key), nativeProblem = key === 'opencode' && bin ? directNativeBinaryProblem(bin, 'OpenCode') : undefined, v = bin && !nativeProblem && !bin.unavailableReason ? await version(bin) : undefined;
        rows.push({ ...base, provider: key, found: !!bin, ...(v ? { version: v } : {}), ...(nativeProblem ? { note: nativeProblem } : bin?.unavailableReason ? { note: bin.unavailableReason } : bin?.needsShell ? { note: `Found; its version was not asked: ${WRAPPER_NOT_ASKED}.` } : bin && !v ? { note: 'Found; it did not report a version.' } : {}) });
      } else if (key === 'local-hermes') {
        const bin = deps.hermesBinary ? resolveBinary(deps.hermesBinary) : undefined;
        rows.push({ ...base, provider: 'local', localRuntime: 'hermes', found: !!bin, note: bin ? 'hermes acp; its version is read at the start of each turn.' : 'hermes was not found (providers.hermesBinary in data/config.json).' });
      } else {
        rows.push({ ...base, provider: 'local', localRuntime: 'strata', found: deps.localServers > 0, note: deps.localServers ? `A model server over HTTP (${deps.localServers} configured); start one from New agent › Local.` : 'No Local model server is configured.' });
      }
    }
    const rules = nebulaRules(deps.paths ?? antigravityPaths());
    return { checkedAt: new Date().toISOString(), runtimes: rows, nebulaRules: rules };
  };
  // one report at a time: a second request while one is being built gets the same one
  return () => (inFlight ??= build().finally(() => { inFlight = undefined; }));
}

/** GET /api/managed/runtimes. Mounted from server/routes.ts; read only, so it needs no approval token. */
export function registerRuntimeRoutes(api: Hono, ctx: AppContext): void {
  const managed = ctx.agents.managed;
  const claudeSelection = () => selectClaudeBinary({
    configuredBinary: ctx.config.providers.claudeBinary,
    hasExplicitProfile: Boolean(ctx.config.providers.claudeProfile),
    dataDir: ctx.config.dataDir,
    resolveExplicit: () => ctx.providers.resolve('claude'),
    resolveInstalled: () => ctx.providers.resolve('claude'),
  });
  const report = runtimesReporter({
    sessions: () => managed?.all() ?? [],
    providerVersion: p => ctx.providers.status(p),
    resolve: p => ctx.providers.resolve(p),
    ...(ctx.config.providers.hermesBinary ? { hermesBinary: ctx.config.providers.hermesBinary } : {}),
    localServers: ctx.config.local?.endpoints?.length ?? 0,
    versions: key => runtimeVersions(ctx.config.dataDir).list(key),
    claudeSkipped: () => claudeSelection().skipped,
    claudeProblem: () => claudeSelection().problem,
  });
  api.get('/managed/runtimes', async (c: Context) => { try { return c.json(await report()); } catch (error) { return fail(c, error); } });
}
