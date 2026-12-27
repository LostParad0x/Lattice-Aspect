import { agyVersion } from '../../agents/managed/antigravity.js';
import { runtimeEnvironment } from '../../agents/managed/runtime-environment.js';
import { probeKey, probeVersionOnce } from '../../agents/managed/version-probe.js';
import type { ResolvedBinary } from '../../providers/common.js';

/**
 * agy's version for the usage request (core.ts, `clientMark`). Google answers with the Gemini limits only when the
 * request names a version of agy, and the app recorded one only after it had run an Antigravity turn itself
 * (runtime-versions.ts). So a new workspace showed the Claude and GPT limits alone until then (measured on the owner's
 * PC, 2026-12-17: both workspaces with no recorded version were asked the plain way and got that one group; the one
 * with a recorded version got both groups).
 *
 * The recorded version comes first and starts nothing. With none, the installed agy is asked `--version`: never a turn,
 * never a sign-in, ended after ten seconds. The scheduler runs one reading at a time. The version is kept in memory
 * for the same binary while the app runs, independently of a turn's longer probe. An agy that gives no version is not
 * asked again for an hour. This runs only for a usage reading the owner has switched on.
 */
export const ASK_MS = 10_000;
export const ASK_AGAIN_MS = 60 * 60_000;

export interface AgyVersionDeps {
  /** The newest release a turn here recorded. */
  recorded: () => string | undefined;
  /** The installed agy; left out by a stand-in service and the tests, so they never start a real one. */
  installed?: () => Promise<ResolvedBinary | undefined>;
  now?: () => number;
  probe?: typeof probeVersionOnce;
}

// A managed turn can record the whole first line, including agy's name. Use only the version number.
const releaseNumber = (line?: string) => /^(?:(?:agy|antigravity(?: cli)?)\s+)?(?:version\s+)?v?(\d{1,4}(?:\.\d{1,4}){1,3})(?=$|[\s+-])/i.exec(agyVersion(line) ?? '')?.[1];

export function agyVersionReader(deps: AgyVersionDeps): (stop?: AbortSignal) => Promise<string | undefined> {
  const now = deps.now ?? Date.now, probe = deps.probe ?? probeVersionOnce;
  let last: { key: string | undefined; at: number; version?: string } | undefined;
  return async (stop) => {
    if (stop?.aborted) return undefined;
    const recorded = releaseNumber(deps.recorded());
    if (recorded || !deps.installed) return recorded;
    // Leave time to end the owned process and close both pipes within the ten-second limit.
    const deadline = AbortSignal.timeout(ASK_MS - 100);
    const signal = stop ? AbortSignal.any([stop, deadline]) : deadline;
    // Include discovery in the deadline. A late discovery never starts a process after opt-out.
    const cancelled = new Promise<undefined>(resolve => signal.addEventListener('abort', () => resolve(undefined), { once: true }));
    const bin = await Promise.race([deps.installed(), cancelled]);
    if (!bin || signal.aborted) return undefined;
    const env = runtimeEnvironment(process.env), key = probeKey('antigravity', bin, env);
    if (last && last.key === key) {
      if (key && last.version) return last.version;
      if (!last.version && now() - last.at < ASK_AGAIN_MS) return undefined;
    }
    // A command may print a version before failing or hanging. Only a clean exit counts.
    const result = await probe(bin, env, ASK_MS, signal);
    if (stop?.aborted) return undefined;
    const version = result.definitive && !signal.aborted ? releaseNumber(result.stdout) : undefined;
    last = { key, at: now(), version };
    return version;
  };
}
