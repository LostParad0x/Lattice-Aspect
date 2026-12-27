import fs from 'node:fs';
import path from 'node:path';

/**
 * How the service runs git, and the programs of Windows itself, in folders it did not make (security review 6.3, findings
 * M1, L2 and L3, closed 2026-11-11; docs/SECURITY.md). Measured on this PC with Node 26.12.1 and git 2.56 in scratch folders:
 *
 *  - Node's spawn of a bare name ("git", "where.exe") searches the child's working folder, or with none given the service's
 *    own, before PATH, unless NoDefaultCurrentDirectoryInExePath is set, which nothing sets for this app. A git.exe left at
 *    the top of a project, an unzipped share or a synced vault ran as the owner on the first automatic `git status`. So git
 *    runs by its absolute path (gitExecutable) and the Windows programs by theirs (systemTool).
 *  - A repository's own config could still start a program during a read, past core.fsmonitor=false: a clean filter on
 *    `status` and `diff` for every file whose recorded size or time no longer match (a fresh unzip: every file), gpg.program
 *    on `log` when the repository sets log.showSignature, and a partial clone's promisor remote's upload-pack when an object
 *    is missing. Each is turned off here: on the command line (which every config file gives way to) and in the environment.
 */

const WIN = process.platform === 'win32';

/** A program of Windows itself (where.exe, taskkill.exe, subst.exe, net.exe, icacls.exe) by its absolute path in System32,
 * never by name. Elsewhere the name as it is. */
export function systemTool(name: string): string {
  return WIN ? path.join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32', name) : name;
}

const GIT_CACHE_MS = 60_000;
let gitCache: { at: number; key: string; path: string | undefined } | undefined;
/** Forget the last discovery when the person asks to check again after installing Git. */
export function resetGitExecutable(): void { gitCache = undefined; }

/** The git executable the owner named (data/config.json providers.gitBinary, which loadConfig passes on as
 * AGENTIC_OS_GIT_BIN, or that variable itself), as given. */
export const GIT_BIN_ENV = 'AGENTIC_OS_GIT_BIN';
const PATH_OF = (env: NodeJS.ProcessEnv) => (env === process.env ? process.env.PATH : Object.entries(env).find(([k]) => k.toUpperCase() === 'PATH')?.[1]) ?? '';
/** PATH's folders as gitExecutable reads them: those given as full local paths, and how many it skipped. */
function pathFolders(pathVar: string): { used: string[]; skipped: number } {
  const all = pathVar.split(path.delimiter).map((s) => s.trim().replace(/^"|"$/g, '')).filter(Boolean);
  const used = all.filter((s) => path.isAbsolute(s) && !/^[\\/]{2}/.test(s));
  return { used, skipped: all.length - used.length };
}
const isFile = (p: string) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
/** Whether a named git can be started as it is: a full local path to the executable itself (on Windows a .exe; a .cmd or
 * .bat needs a shell, which the app never uses for git). */
const usableNamed = (p: string) => path.isAbsolute(p) && !/^[\\/]{2}/.test(p) && (!WIN || /\.exe$/i.test(p)) && isFile(p);

/**
 * git by its absolute path: the one the owner named (GIT_BIN_ENV), else the first git.exe on an absolute PATH entry, as the
 * shared tools and the git broker find it (agents/managed/git-broker.ts hostGit). Relative and empty entries are skipped, so
 * the working folder never counts, and so are network entries (\\host\share), which would make the service wait on another
 * machine. Kept for a minute per PATH. undefined: git is not where this looks; gitMissingReason says where it looked.
 */
export function gitExecutable(env: NodeJS.ProcessEnv = process.env, now = Date.now()): string | undefined {
  const named = env[GIT_BIN_ENV]?.trim();
  if (named) return usableNamed(named) ? named : undefined;
  const pathVar = PATH_OF(env);
  // A running app keeps the PATH it started with. The full Windows installer normally puts its
  // launcher under Program Files even before a newly opened shell receives the updated PATH.
  const programRoots = WIN ? [env.ProgramW6432, env.ProgramFiles, env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs')].filter((dir): dir is string => !!dir && /^[A-Za-z]:[\\/]/.test(dir)) : [];
  const cacheKey = JSON.stringify([pathVar, programRoots]);
  if (gitCache && gitCache.key === cacheKey && now - gitCache.at < GIT_CACHE_MS) return gitCache.path;
  const found = pathFolders(pathVar).used.map((dir) => path.join(dir, WIN ? 'git.exe' : 'git')).find(isFile)
    ?? programRoots.map(dir => path.join(dir, 'Git', 'cmd', 'git.exe')).find(isFile);
  gitCache = { at: now, key: cacheKey, path: found };
  return found;
}

/** Why git cannot run, said exactly (where it looked, what it skips, how to name one), or undefined when it can. For the
 * reasons a look or a held send gives (review of 2026-11-11). */
export function gitMissingReason(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (gitExecutable(env)) return undefined;
  const named = env[GIT_BIN_ENV]?.trim();
  if (named) return `git was not found: providers.gitBinary (or ${GIT_BIN_ENV}) names ${named}, which is not ${WIN ? 'a git.exe' : 'a git executable'} given by its full local path on this PC. Name the executable itself, not a .cmd or .bat file.`;
  const { used, skipped } = pathFolders(PATH_OF(env));
  return `git was not found: Lattice Aspect looked for ${WIN ? 'git.exe' : 'git'} in the ${used.length} folder${used.length === 1 ? '' : 's'} on PATH given as full local paths${skipped ? ` (it skips the ${skipped} relative or network entr${skipped === 1 ? 'y' : 'ies'})` : ''} and never in the working folder${WIN ? ', also checking the standard system and per-user Git installation folders and skipping .cmd and .bat files' : ''}. Install Git, or name the executable as providers.gitBinary in data/config.json (or ${GIT_BIN_ENV}).`;
}

/**
 * What every read-only git call starts with: no optional locks (the index is never refreshed or written), no fsmonitor
 * (its hook, or its daemon), no untracked cache write, no hooks, no signature check (log.showSignature would run the
 * repository's gpg.program on `log`), no pager, and a submodule's change shown as its commits only (diff.submodule=short:
 * "diff" or "log" start a git inside the submodule, which runs with the submodule's own config, where none of these
 * reach; review of 2026-11-11). Set on the command line, so no config file can turn one back on.
 */
export const GIT_READ_ARGS: readonly string[] = ['--no-optional-locks', '--no-pager', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-c', `core.hooksPath=${WIN ? 'NUL' : '/dev/null'}`, '-c', 'log.showSignature=false', '-c', 'diff.submodule=short'];

/**
 * And in the environment of every read-only git call: no fetch of a missing object from a partial clone's promisor remote
 * (which runs that remote's upload-pack, a command the repository's config can name), no transport of any kind
 * (GIT_ALLOW_PROTOCOL overrides every protocol.*.allow setting; no protocol is named "none"), no prompt, no optional lock.
 */
export const GIT_READ_ENV: Readonly<Record<string, string>> = { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'none', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };

/** The listing of filter drivers with where each was set (git 2.26 and later), and the same without where (older git). */
export const FILTER_LIST_ARGS: readonly string[] = ['config', '--show-scope', '-z', '--get-regexp', '^filter\\..+\\.(clean|smudge|process)$'];
export const FILTER_LIST_UNSCOPED_ARGS: readonly string[] = ['config', '-z', '--get-regexp', '^filter\\..+\\.(clean|smudge|process)$'];

/** Whether a git command reads files' contents through the repository's filters (and so needs filterOverrides first).
 * vault/vault-git.ts adds `cat-file --filters` for its own reads (vaultReadEmptiesFilters). */
export function readsThroughFilters(args: readonly string[]): boolean {
  const sub = args.find((a) => !a.startsWith('-'));
  return sub === 'status' || sub === 'diff';
}

/**
 * The `-c` settings that empty, for one command, every filter driver the repository itself defines: in its own config, a
 * worktree's config, or a file one of them includes (git reports those under the including file's scope). Drivers from the
 * owner's own global or system config are left as they are, Git LFS's among them, and so is a repository's driver set
 * exactly as the owner's config sets it; a repository that sets one differently has the whole driver emptied.
 * From the output of FILTER_LIST_ARGS (`scope NUL key LF value NUL`, scoped: true) or FILTER_LIST_UNSCOPED_ARGS (every
 * driver emptied, since where it was set is not known). code 1 is git's "none found". undefined: the listing failed, or a
 * driver's name cannot be written on a command line (it holds "=" or a line break), and the caller runs nothing that reads
 * file contents: it reports that git could not run.
 */
export function filterOverridesFrom(listing: { code: number | null; out: string }, scoped: boolean): string[] | undefined {
  if (listing.code === 1 && !listing.out.replace(/\0/g, '').trim()) return [];
  if (listing.code !== 0) return undefined;
  const parts = listing.out.split('\0');
  // the owner's own definitions (global, system), and each driver's settings the repository itself makes
  const owner = new Map<string, string>(), local = new Map<string, Map<string, string>>();
  for (let i = 0; i < parts.length; i++) {
    let scope: string | undefined;
    if (scoped) { scope = parts[i]; i++; }
    const entry = parts[i];
    if (entry === undefined || entry === '') continue;
    const cut = entry.indexOf('\n'), key = cut === -1 ? entry : entry.slice(0, cut), value = cut === -1 ? '' : entry.slice(cut + 1);
    const m = /^filter\.(.+)\.(clean|smudge|process)$/i.exec(key);
    if (!m) return undefined;
    const name = m[1]!, setting = m[2]!.toLowerCase();
    if (/[=\r\n\0]/.test(name)) return undefined;
    if (scoped && (scope === 'global' || scope === 'system')) { owner.set(`${name}\0${setting}`, value); continue; }
    if (!local.has(name)) local.set(name, new Map());
    local.get(name)!.set(setting, value);
  }
  // A driver the repository sets exactly as the owner's own config does (`git lfs install --local` writes the global LFS
  // lines again) is the owner's own command and is kept (review of 2026-11-11). Any other repository setting empties the
  // whole driver: emptying it also takes away the owner's global one of that name, which is as it must be, since the
  // repository's settings would run in its place. Unscoped (an older git), every driver is emptied.
  const emptied = [...local].filter(([name, settings]) => !scoped || [...settings].some(([setting, value]) => owner.get(`${name}\0${setting}`) !== value)).map(([name]) => name);
  return emptied.flatMap((d) => ['-c', `filter.${d}.clean=`, '-c', `filter.${d}.smudge=`, '-c', `filter.${d}.process=`, '-c', `filter.${d}.required=false`]);
}

/** git's answer to an option it does not know (the scoped listing on a git older than 2.26). */
export const GIT_USAGE_EXIT = 129;

/**
 * The repository's own filter drivers, emptied for one command that reads file contents: listed with `list` (where each
 * was set, or without where on a git older than 2.26), then filterOverridesFrom. undefined as there, and when the listing
 * was cut short. For a caller that runs git its own way (vault/vault-git.ts, 2026-11-20).
 */
export async function listFilterOverrides(list: (args: readonly string[]) => Promise<{ code: number | null; out: string; truncated?: boolean }>): Promise<string[] | undefined> {
  let listed = await list(FILTER_LIST_ARGS), scoped = true;
  if (listed.code === GIT_USAGE_EXIT) { listed = await list(FILTER_LIST_UNSCOPED_ARGS); scoped = false; }
  return listed.truncated ? undefined : filterOverridesFrom(listed, scoped);
}
