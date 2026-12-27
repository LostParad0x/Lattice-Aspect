import type { ResolvedBinary } from '../../common.js';

/**
 * A runtime binary that cannot be launched (2026-12-10, fail closed): a v3 driver given no resolved binary, or whose
 * configured one could not be resolved, gets this instead of a bare command name. `spawnArgs` refuses any binary with an
 * `unavailableReason`, so nothing is spawned and the turn fails with the plain reason, rather than the operating system
 * finding some other copy of the program on PATH, with whatever sign-in that copy finds.
 */
export function missingBinary(name: string, label: string, setting: string, configured?: string): ResolvedBinary {
  const reason = configured
    ? `Configured providers.${setting} (${configured}) was not found or could not be resolved. Lattice Aspect runs only the ${label} it is configured with and does not look for another. Point providers.${setting} in data/config.json at its executable.`
    : `${label} was not found. Lattice Aspect runs only the ${label} it is configured with and does not look for another. Install ${label}, or point providers.${setting} in data/config.json at its executable.`;
  return { path: configured ?? name, needsShell: false, unavailableReason: reason };
}
