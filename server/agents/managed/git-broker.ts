import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { GIT_BIN_ENV, FILTER_LIST_ARGS, FILTER_LIST_UNSCOPED_ARGS, GIT_USAGE_EXIT, filterOverridesFrom, gitExecutable, readsThroughFilters } from '../../lib/git-safety.js';

/**
 * Read-only Git inspection for a Codex Project Restricted runtime (access contract 2, 2026-10-10). Git cannot run inside
 * the MXC container on this PC (it cannot resolve its own working folder: the container may not read the drive root),
 * so Agentic OS answers four fixed Codex dynamic tools on the host instead: status, diff, log and show for the
 * runtime's own work folder, and only when that folder is the repository's top level (no path outside it can be named).
 * Never a shell: fixed argument vectors, validated revisions and relative pathspecs after `--`, no optional locks (no
 * index writes), no pager, external diff, text conversion, fsmonitor or prompts; output is bounded. These run on the host,
 * outside the runtime's sandbox, in a folder the runtime can write, so nothing the repository's own config names may run
 * (security review 6.3, M1, 2026-11-11; lib/git-safety.ts): no signature check (log.showSignature would run its
 * gpg.program on `log`), the repository's own filter drivers emptied for a status or a diff, submodules not entered, and
 * no lazy fetch or transport of any kind.
 */
export const GIT_TOOL_NAMES = ['agentic_git_status', 'agentic_git_diff', 'agentic_git_log', 'agentic_git_show'] as const;
export type GitToolName = typeof GIT_TOOL_NAMES[number];
export const GIT_TOOLS = [
  { type: 'function', name: 'agentic_git_status', description: 'Git status of your work folder (branch, staged, unstaged and untracked files). Read only; Lattice Aspect runs it on the host because git cannot run inside this sandbox.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { type: 'function', name: 'agentic_git_diff', description: 'Git diff of your work folder. staged=true compares the index with HEAD; otherwise the working tree is compared with the index, or with `base` (a commit) when given. paths limits it to relative paths; stat=true gives a summary only. Read only.', inputSchema: { type: 'object', properties: { staged: { type: 'boolean' }, base: { type: 'string', description: 'A commit: HEAD, HEAD~N, HEAD^ or a hex commit id' }, paths: { type: 'array', items: { type: 'string' }, maxItems: 20 }, stat: { type: 'boolean' } }, additionalProperties: false } },
  { type: 'function', name: 'agentic_git_log', description: 'Recent commits of your work folder repository, one line each. Read only.', inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 50 }, path: { type: 'string', description: 'Optional relative path to limit the history to' } }, additionalProperties: false } },
  { type: 'function', name: 'agentic_git_show', description: 'One commit of your work folder repository: message and diff (or stat=true for a summary). Read only.', inputSchema: { type: 'object', properties: { rev: { type: 'string', description: 'HEAD, HEAD~N, HEAD^ or a hex commit id' }, stat: { type: 'boolean' } }, required: ['rev'], additionalProperties: false } },
];

const REV = /^(HEAD(~\d{1,4}|\^{1,4})?|[0-9a-fA-F]{4,40})$/;
const MAX_OUTPUT = 100_000;
export const isGitTool = (name: unknown): name is GitToolName => typeof name === 'string' && (GIT_TOOL_NAMES as readonly string[]).includes(name);

function relativePath(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 300) throw new Error('Paths must be short relative paths inside your work folder.');
  const p = value.trim().replace(/\\/g, '/');
  if (path.posix.isAbsolute(p) || path.win32.isAbsolute(value) || /^[a-zA-Z]:/.test(p) || p.split('/').includes('..') || p.startsWith(':') || /[\0\r\n]/.test(p)) throw new Error(`"${value}" is not a relative path inside your work folder.`);
  return p;
}
function rev(value: unknown): string { if (typeof value !== 'string' || !REV.test(value.trim())) throw new Error('A revision must be HEAD, HEAD~N, HEAD^ or a hex commit id.'); return value.trim(); }
function args(tool: GitToolName, input: any): string[] {
  const a = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const allowed: Record<GitToolName, string[]> = { agentic_git_status: [], agentic_git_diff: ['staged', 'base', 'paths', 'stat'], agentic_git_log: ['limit', 'path'], agentic_git_show: ['rev', 'stat'] };
  const extra = Object.keys(a).find(k => !allowed[tool].includes(k)); if (extra) throw new Error(`Unknown argument "${extra}".`);
  // a submodule's own status runs with its own config, whose filter drivers are not emptied here: submodules are not entered
  if (tool === 'agentic_git_status') return ['status', '--porcelain=v1', '--branch', '--untracked-files=all', '--ignore-submodules=dirty'];
  if (tool === 'agentic_git_diff') {
    const paths = a.paths === undefined ? [] : Array.isArray(a.paths) && a.paths.length <= 20 ? a.paths.map(relativePath) : (() => { throw new Error('paths must be a list of up to 20 relative paths.'); })();
    return ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=dirty', ...(a.staged === true ? ['--cached'] : []), ...(a.stat === true ? ['--stat'] : []), ...(a.base !== undefined ? ['--end-of-options', rev(a.base)] : []), '--', ...paths];
  }
  if (tool === 'agentic_git_log') {
    const limit = a.limit === undefined ? 20 : Number.isInteger(a.limit) && a.limit >= 1 && a.limit <= 50 ? a.limit : (() => { throw new Error('limit must be 1 to 50.'); })();
    return ['log', '--oneline', '--no-decorate', '--no-color', `-n${limit}`, '--', ...(a.path !== undefined ? [relativePath(a.path)] : [])];
  }
  return ['show', '--no-ext-diff', '--no-textconv', '--no-color', '--format=fuller', ...(a.stat === true ? ['--stat'] : []), '--end-of-options', rev(a.rev)];
}

/** Use Setup's Git selection for both Diff review and managed tools, including an unavailable explicit choice. */
/** Keep Setup's Git selection on the host side. Never add this setting to a provider's environment. */
export function gitBrokerEnvironment(runtime: NodeJS.ProcessEnv, source: NodeJS.ProcessEnv = process.env, selected?: string): NodeJS.ProcessEnv {
  const named = selected?.trim() || source[GIT_BIN_ENV]?.trim();
  return named ? { ...runtime, [GIT_BIN_ENV]: named } : runtime;
}

export function hostGit(env: NodeJS.ProcessEnv): string | undefined {
  return gitExecutable(env);
}

/** System and user configuration stay in effect (line endings must match the user's own git); every setting that could
 * start a program for these commands is overridden: in the environment (no prompt, pager, external diff, lazy fetch of a
 * partial clone's missing objects or transport of any kind) and on the command line (hardened). */
function safeEnvOf(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const safeEnv: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_PAGER: 'cat', PAGER: 'cat', GIT_EXTERNAL_DIFF: '', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'none' };
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'PATH', 'Path', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'TEMP', 'TMP', 'LOCALAPPDATA', 'APPDATA']) if (env[key]) safeEnv[key] = env[key];
  return safeEnv;
}
// diff.submodule=short: a show or a diff never starts a git inside a submodule, which would run with the submodule's own
// config (its diff drivers and filters), where none of these settings reach (review of 2026-11-11, item 1)
const hardened = (cwd: string) => ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-c', 'core.pager=cat', '-c', 'diff.external=', '-c', 'color.ui=never', '-c', 'core.hooksPath=NUL', '-c', 'log.showSignature=false', '-c', 'diff.submodule=short', '--no-pager', '-C', cwd];
const exitCode = (error: Error | null) => (error ? (typeof (error as any).code === 'number' ? (error as any).code : null) : 0);

/**
 * One fixed read on the host for a turn's project evidence (project-evidence.ts, 2026-12-01): `cat-file blob HEAD:./<path>`
 * or `check-ignore -q -- <path>`, nothing else, with these same hardened settings, a 10-second limit and at most maxBytes of
 * output (a longer blob answers maxBytes + 1 bytes, which the caller treats as too large). Never a shell; a blob read starts
 * no filter or text conversion. An unavailable Git executable answers code null.
 */
export function hostGitRead(env: NodeJS.ProcessEnv): (cwd: string, argv: string[], maxBytes: number) => Promise<{ code: number | null; out: Buffer }> {
  const git = hostGit(env);
  return (cwd, argv, maxBytes) => {
    const fixed = (argv[0] === 'cat-file' && argv[1] === 'blob' && argv.length === 3 && /^HEAD:\.\/[^\0\r\n]+$/.test(argv[2]!)) || (argv[0] === 'check-ignore' && argv[1] === '-q' && argv[2] === '--' && argv.length === 4 && !/[\0\r\n]/.test(argv[3]!));
    if (!git || !fixed) return Promise.resolve({ code: null, out: Buffer.alloc(0) });
    return new Promise((resolve) => execFile(git, [...hardened(cwd), ...argv], { cwd, env: safeEnvOf(env), windowsHide: true, timeout: 10_000, maxBuffer: Math.max(1024, maxBytes + 1), encoding: 'buffer' }, (error, stdout) => {
      const out = Buffer.isBuffer(stdout) ? stdout : Buffer.alloc(0);
      // past maxBuffer the child is ended: the blob is longer than the caller keeps
      if (error && /maxBuffer/i.test(error.message)) { resolve({ code: 0, out: Buffer.alloc(maxBytes + 1) }); return; }
      resolve({ code: exitCode(error), out: out.subarray(0, maxBytes + 1) });
    }));
  };
}

function run(git: string, cwd: string, argv: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; out: string; truncated: boolean }> {
  return new Promise(resolve => execFile(git, [...hardened(cwd), ...argv], { cwd, env: safeEnvOf(env), windowsHide: true, timeout: 20_000, maxBuffer: 4 * MAX_OUTPUT, encoding: 'utf8' }, (error, stdout, stderr) => {
    const text = `${stdout ?? ''}${stderr ? `\n${stderr}` : ''}`;
    resolve({ code: exitCode(error), out: text.slice(0, MAX_OUTPUT), truncated: text.length > MAX_OUTPUT });
  }));
}

/** The repository's own filter drivers, each emptied for one status or diff (lib/git-safety.ts filterOverridesFrom), or
 * undefined when they cannot be listed. */
function filterOverrides(git: string, cwd: string, env: NodeJS.ProcessEnv): Promise<string[] | undefined> {
  const list = (argv: readonly string[]) => new Promise<{ code: number | null; out: string }>(resolve => execFile(git, [...hardened(cwd), ...argv], { cwd, env: safeEnvOf(env), windowsHide: true, timeout: 20_000, maxBuffer: 1024 * 1024, encoding: 'utf8' }, (error, stdout) => resolve({ code: exitCode(error), out: stdout ?? '' })));
  return list(FILTER_LIST_ARGS).then(async (r) => (r.code === GIT_USAGE_EXIT ? filterOverridesFrom(await list(FILTER_LIST_UNSCOPED_ARGS), false) : filterOverridesFrom(r, true)));
}

/** Answer one Git tool call for `workRoot`. Errors are returned as text for the model; nothing is thrown. */
export async function runGitTool(workRoot: string, tool: unknown, input: unknown, env: NodeJS.ProcessEnv): Promise<{ text: string; success: boolean }> {
  if (!isGitTool(tool)) return { text: 'Unknown tool.', success: false };
  const git = hostGit(env);
  if (!git) return { text: 'Git inspection is unavailable. Check the Git installation selected in Setup.', success: false };
  let argv: string[];
  try { argv = args(tool, input); } catch (error) { return { text: (error as Error).message, success: false }; }
  const top = await run(git, workRoot, ['rev-parse', '--show-toplevel'], env);
  if (top.code !== 0) return { text: 'Your work folder is not a Git repository.', success: false };
  let same = false;
  try {
    const topPath = top.out.trim().split(/\r?\n/)[0]!;
    if (path.isAbsolute(topPath)) {
      const actual = fs.realpathSync.native(topPath), expected = fs.realpathSync.native(workRoot);
      same = process.platform === 'win32' ? actual.toLowerCase() === expected.toLowerCase() : actual === expected;
    }
  } catch { same = false; }
  if (!same) return { text: 'Git inspection is available only when your work folder is the repository root, so nothing outside the folder can be shown.', success: false };
  const filters = readsThroughFilters(argv) ? await filterOverrides(git, workRoot, env) : [];
  if (!filters) return { text: 'The repository\'s filter settings could not be read, so Git inspection did not run.', success: false };
  const result = await run(git, workRoot, [...filters, ...argv], env);
  const body = result.out.trim() || (tool === 'agentic_git_status' ? '(clean)' : '(no output)');
  return { text: `${body}${result.truncated ? '\n[output truncated at 100 KB]' : ''}`, success: result.code === 0 };
}
