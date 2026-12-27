import type { AppConfig } from '../../config.js';
import { resolveBinaryAsync, type ResolvedBinary } from '../../providers/common.js';
import { treeEvidence } from '../../lib/evidence.js';
import { pinRuntimeBinary } from './binary-identity.js';
import { claudeRoute, isExplicitClaudeBinary, selectClaudeBinary } from './claude-preflight.js';
import { defaultGrokBinary } from './crew-binaries.js';

/**
 * What the first send after each start of the service would otherwise wait for, made ready in the background once the
 * service is listening (package G, 2026-11-13). Only what starts no runtime: the evidence worker's thread (the "before"
 * repository look of a send runs on it), and the content hash of each installed runtime's executable that its turns pin
 * (binary-identity.ts: on the owner's PC Claude Code's 330 MB took about 190 ms, agy's 232 MB 120 ms, grok's 173 MB 95 ms).
 * To find an executable named without a folder it asks `where.exe <name>` as the app's own asynchronous lookup does
 * (resolveBinaryAsync, its own 8 s limit). That is every process it can start.
 *
 * One step at a time, each within its own limit (a step past it is left to finish by itself, and none holds a process),
 * after a wait so the page's first load goes first. A send that arrives meanwhile joins the hash in progress instead of
 * reading the file again (binary-identity.ts). Nothing here signs in, talks to a provider or costs usage. A runtime that is
 * not installed, not allowed to run or not authorized is skipped without a word. It stops at the first step that finds
 * Pause everything holding or the service closing. Started only by a real boot (server/start.ts), never by a test's app.
 *
 * Left out, measured on the owner's PC the same day: each CLI's `--version` and `--help` and Codex's schema. Each is a
 * process whose spawn holds the thread that starts it (claude.exe 990 ms, agy 700 ms, grok 550 ms, codex.exe 300 ms),
 * and those probes start theirs on the service's thread: at start they would hold the page's first load, and any send
 * meanwhile, for as long. Codex's executable is not pinned by content, so there is nothing of it to hash.
 */
export interface WarmUpDeps {
  config: AppConfig;
  /** Pause everything's hold, as every dispatch point reads it (a reason, or undefined). */
  paused?: () => string | undefined;
  /** Whether the service is closing. */
  closing: () => boolean;
  /** The wait before the first step (default 5 s). */
  waitMs?: number;
  /** Each step's own limit (default 30 s). */
  stepMs?: number;
  /** How an executable is found by name (a test names its own); the app's asynchronous lookup otherwise. */
  resolve?: (name: string) => Promise<ResolvedBinary | undefined>;
}
export type WarmOutcome = 'ready' | 'skipped' | 'failed' | 'past its limit';
export interface WarmStep { step: string; outcome: WarmOutcome; ms: number }
/** The runtimes whose turns pin their executable by content (each adapter's pinRuntimeBinary). */
export const WARMED_RUNTIMES = ['claude', 'antigravity', 'grok'] as const;

/** The executable a runtime's turns run, found as its adapter finds it (service.ts adapter() and claudeSetup(),
 * providers/index.ts resolve()); undefined when it is not installed, not allowed or not authorized. */
async function executable(deps: WarmUpDeps, runtime: typeof WARMED_RUNTIMES[number]): Promise<ResolvedBinary | undefined> {
  const p = deps.config.providers, find = deps.resolve ?? ((name: string) => resolveBinaryAsync(name, { warmUp: true }));
  if (runtime === 'claude') {
    if (!claudeRoute(p.claudeManagedAuth, p.claudeManagedRoute)) return undefined;
    const explicit = isExplicitClaudeBinary(p.claudeBinary);
    const installed = await find(p.claudeBinary);
    const selected = selectClaudeBinary({
      configuredBinary: p.claudeBinary,
      hasExplicitProfile: Boolean(p.claudeProfile),
      dataDir: deps.config.dataDir,
      ...(explicit ? { resolveExplicit: () => installed } : { resolveInstalled: () => installed }),
    });
    return selected.problem ? undefined : selected.chosen;
  }
  return find(runtime === 'antigravity' ? p.antigravityBinary ?? 'agy' : p.grokBinary ?? defaultGrokBinary());
}

/** Waits ms without keeping the service alive. */
const pause = (ms: number) => new Promise<void>((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); });

export async function warmUp(deps: WarmUpDeps): Promise<WarmStep[]> {
  const done: WarmStep[] = [], limit = deps.stepMs ?? 30_000;
  const stopped = () => deps.closing() || !!deps.paused?.();
  /** One step under its limit; never throws. */
  const step = async (name: string, work: () => Promise<WarmOutcome>) => {
    const began = Date.now();
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<WarmOutcome>((resolve) => { timer = setTimeout(() => resolve('past its limit'), limit); timer.unref?.(); });
    const outcome = await Promise.race([work().catch((): WarmOutcome => 'failed'), late]);
    clearTimeout(timer);
    done.push({ step: name, outcome, ms: Date.now() - began });
  };
  await pause(deps.waitMs ?? 5000);
  if (stopped()) return done;
  // the thread is started by its first job; this one asks nothing of any repository
  await step('evidence worker', async () => { await treeEvidence(undefined, { lane: 'background', timeoutMs: 5000 }); return 'ready'; });
  if (!deps.config.providers.allowManagedSessions) return done;
  for (const runtime of WARMED_RUNTIMES) {
    if (stopped()) return done;
    await step(`${runtime} executable`, async () => {
      const bin = await executable(deps, runtime);
      if (!bin || bin.needsShell || bin.unavailableReason) return 'skipped';
      if (stopped()) return 'skipped';
      await pinRuntimeBinary(bin);
      return 'ready';
    });
  }
  return done;
}
