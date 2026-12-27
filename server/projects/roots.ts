import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AppConfig } from '../config.js';
import { isInside } from '../lib/paths.js';
import { localManagedPath, supportedManagedPath } from '../agents/managed/path-policy.js';

/**
 * Which folders may be a project's folder (security review 6.3, finding M4, closed 2026-11-11). A project's folder joins
 * the folders the app reads for this start, git runs in it to show its state, and agents can be started there, so a few
 * are refused, each before anything about it is looked up:
 *  - a network or device path (\\host\share, \\?\, \\.\), a drive-relative or relative one, an 8.3 short name, a name with
 *    a trailing dot or space or a stream (":"): the spelling rules managed agents' folders keep (path-policy.ts
 *    supportedManagedPath). A network path is never asked about: asking would open a connection to that machine and hand
 *    it this account's sign-in (NTLM).
 *  - a whole drive, and the home folder itself or any folder above it: everything the account holds would be one project.
 *  - the app's own stores of private data: its data folder, its maps, its backups, the vault's history and its per-user
 *    folder (~/.agentic-os), or a folder inside one. A folder that holds them is allowed: a checkout of this app is a
 *    project like any other, and its data folder stays closed to the file routes and to agents.
 * Then the folder is followed, link by link, as a managed agent's folder is (path-policy.ts localManagedPath: a link to a
 * network or device location is refused before it is followed), and the same rules are applied to where it leads. A
 * project with no folder is not checked here.
 */
export interface RootPlaces {
  home: string;
  /** The app's private stores: data, indexes, backups, vault history, the per-user folder. */
  stores: string[];
}

export function rootPlaces(config: Pick<AppConfig, 'dataDir' | 'indexesDir' | 'paths'>, home = os.homedir()): RootPlaces {
  const p = config.paths;
  return { home, stores: [config.dataDir, config.indexesDir, ...(p?.backups ? [p.backups] : []), ...(p?.vaultHistory ? [p.vaultHistory] : []), p?.userDir ?? path.join(home, '.agentic-os')] };
}

function placeProblem(abs: string, places: RootPlaces): string | undefined {
  if (path.parse(abs).root.toLowerCase() === path.resolve(abs).toLowerCase() || /^[a-z]:[\\/]?$/i.test(abs)) return `${abs} is a whole drive. Choose the folder that holds the project.`;
  if (isInside(abs, places.home)) return `${abs} is your home folder${path.resolve(abs).toLowerCase() === path.resolve(places.home).toLowerCase() ? '' : ', or a folder above it'}: everything your account holds would be one project. Choose the folder that holds the project.`;
  const store = places.stores.find((s) => isInside(s, abs));
  if (store) return `${abs} is Lattice Aspect's own data (${store}). Choose the folder that holds the project.`;
  return undefined;
}

/** Why `raw` may not be a project's folder, in a sentence, or undefined when it may. Nothing is looked up for a spelling
 * the rules refuse; a local one is followed link by link and must be a folder that is there. allowMissing (an import: an
 * older export, another PC): a folder that passes every rule but is not there is no reason to refuse; only the hazards are
 * (review of 2026-11-11, item 3). */
export function projectRootProblem(raw: unknown, places: RootPlaces, opts: { allowMissing?: boolean } = {}): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return 'Name the project\'s folder by its full path.';
  // judged exactly as it will be stored (path.resolve of it): a space before it fails the full-path rule, one after it the
  // spelling rules
  const spelled = raw;
  if (!path.isAbsolute(spelled) || !supportedManagedPath(spelled) || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(spelled))) {
    return `${spelled} is not a folder on this PC by its full path. Lattice Aspect does not use network or device paths (\\\\host\\share, \\\\?\\), relative or drive-relative paths, 8.3 short names, or names ending in a dot or a space for a project's folder.`;
  }
  const abs = path.resolve(spelled);
  const lexical = placeProblem(abs, places);
  if (lexical) return lexical;
  // every link on the way is checked before it is followed; the part that is not there yet is kept as it is spelled
  const real = localManagedPath(abs, true);
  if (!real) return `${abs} leads, through a link on its way, to a network or device location, or cannot be read.`;
  if (path.resolve(real).toLowerCase() !== abs.toLowerCase()) {
    const followed = placeProblem(real, places);
    if (followed) return `${abs} leads to ${real}. ${followed}`;
  }
  let st: fs.Stats;
  try { st = fs.statSync(real); } catch (error) { return opts.allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : `Folder not found on this machine: ${abs}`; }
  if (!st.isDirectory()) return `${abs} is a file, not a folder.`;
  return undefined;
}
