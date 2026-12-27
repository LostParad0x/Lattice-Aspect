import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { assertProcessScopeOpen, trackProcess } from '../lib/process-scope.js';
import { FILTER_LIST_ARGS, FILTER_LIST_UNSCOPED_ARGS, GIT_USAGE_EXIT, filterOverridesFrom, readsThroughFilters } from '../lib/git-safety.js';
import { endOwnedChild } from '../providers/common.js';
import { ToolError } from './registry.js';

/**
 * Read-only git for the shared tools (2026-10-24). One git process at a time per call, with fixed arguments the caller
 * cannot extend, in a project folder that must be its repository's top level. Nothing is written: no optional locks (no
 * index refresh), no fsmonitor (it could start a daemon or run a hook), no untracked cache, hooks pointed at nothing, no
 * pager or prompts, and no fetch. GIT_CEILING_DIRECTORIES stops git from finding a repository above the project folder,
 * so an enclosing home-folder repository is never read. The environment is a short allowlist (git-broker.ts keeps the
 * same one): the service's own settings never reach git. The process belongs to the service's process scope (Quit ends
 * it), and the call's signal ends it too. Output is bounded; stderr is drained and never returned (it can name paths).
 * Nothing the repository's own config names may run either (security review 6.3, M1, 2026-11-11; lib/git-safety.ts): no
 * signature check (log.showSignature runs its gpg.program), no lazy fetch or transport, and before a status or a diff its
 * own filter drivers are emptied.
 */

const HARDENED = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-c', 'core.hooksPath=NUL', '-c', 'core.pager=cat', '-c', 'color.ui=never', '-c', 'log.showSignature=false', '-c', 'diff.submodule=short', '--no-pager'];
const ENV_KEYS = ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'PATH', 'Path', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'TEMP', 'TMP', 'LOCALAPPDATA', 'APPDATA'];

export interface GitRead {
  code: number | null;
  out: Buffer;
  /** stdout reached maxBytes and git was stopped. */
  truncated: boolean;
}

function end(child: ChildProcess): void {
  try {
    endOwnedChild(child);
  } catch {
    child.kill();
  }
}

/** Runs `git <hardened> -C root <args>` and resolves with its exit code and bounded stdout. A status or a diff runs with the
 * repository's own filter drivers emptied (lib/git-safety.ts); when they cannot be listed, git does not run. */
export async function gitRead(git: string, root: string, args: string[], opts: { signal: AbortSignal; maxBytes: number; timeoutMs: number }): Promise<GitRead> {
  if (!readsThroughFilters(args)) return gitOnce(git, root, args, opts);
  const list = { ...opts, maxBytes: 1024 * 1024 };
  let listed = await gitOnce(git, root, [...FILTER_LIST_ARGS], list), scoped = true;
  if (listed.code === GIT_USAGE_EXIT) { listed = await gitOnce(git, root, [...FILTER_LIST_UNSCOPED_ARGS], list); scoped = false; }
  const filters = listed.truncated ? undefined : filterOverridesFrom({ code: listed.code, out: listed.out.toString('utf8') }, scoped);
  if (!filters) throw new ToolError('unavailable', 'GIT_FILTERS', 'The repository\'s filter settings could not be read, so git did not run.');
  return gitOnce(git, root, [...filters, ...args], opts);
}

function gitOnce(git: string, root: string, args: string[], opts: { signal: AbortSignal; maxBytes: number; timeoutMs: number }): Promise<GitRead> {
  return new Promise<GitRead>((resolve, reject) => {
    if (opts.signal.aborted) return reject(new ToolError('cancelled', 'CANCELLED', 'The call was cancelled.'));
    try {
      assertProcessScopeOpen();
    } catch {
      return reject(new ToolError('unavailable', 'SHUTTING_DOWN', 'Lattice Aspect is shutting down.'));
    }
    const env: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_PAGER: 'cat', PAGER: 'cat', LC_ALL: 'C', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'none' };
    // Windows names are case-insensitive: one spelling of each (PATH and Path are the same variable)
    for (const key of ENV_KEYS) if (process.env[key] && !Object.keys(env).some((k) => k.toLowerCase() === key.toLowerCase())) env[key] = process.env[key];
    const parent = path.dirname(root);
    if (parent !== root) env.GIT_CEILING_DIRECTORIES = parent;
    let child: ChildProcess;
    try {
      child = spawn(git, [...HARDENED, '-C', root, ...args], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      return reject(new ToolError('unavailable', 'GIT_UNAVAILABLE', 'Git could not be started.'));
    }
    trackProcess(child, () => end(child));
    const chunks: Buffer[] = [];
    let bytes = 0;
    let truncated = false;
    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = () => {
      end(child);
      settle(() => reject(new ToolError('cancelled', 'CANCELLED', 'The call was cancelled.')));
    };
    const timer = setTimeout(() => {
      end(child);
      settle(() => reject(new ToolError('timeout', 'TIMEOUT', 'Git did not answer in time and was stopped.')));
    }, opts.timeoutMs);
    opts.signal.addEventListener('abort', onAbort, { once: true });
    child.stdout!.on('data', (d: Buffer) => {
      if (truncated) return;
      if (bytes + d.length > opts.maxBytes) {
        chunks.push(d.subarray(0, opts.maxBytes - bytes));
        bytes = opts.maxBytes;
        truncated = true;
        end(child);
        return;
      }
      chunks.push(d);
      bytes += d.length;
    });
    child.stderr!.resume();
    child.on('error', () => settle(() => reject(new ToolError('unavailable', 'GIT_UNAVAILABLE', 'Git could not be started.'))));
    // ended from outside (the service's Quit ends the scope's processes): stopped, never mistaken for git's own answer
    child.on('close', (code) => settle(() => (truncated ? resolve({ code: null, out: Buffer.concat(chunks), truncated }) : code === null ? reject(new ToolError('error', 'GIT_STOPPED', 'Git was stopped before it finished.')) : resolve({ code, out: Buffer.concat(chunks), truncated }))));
  });
}

const OPERATIONS = [['MERGE_HEAD', 'merge'], ['REBASE_HEAD', 'rebase'], ['rebase-merge', 'rebase'], ['rebase-apply', 'rebase'], ['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert']] as const;
export type GitOperation = (typeof OPERATIONS)[number][1];

/** A merge, rebase, cherry-pick or revert in progress, from the markers in the git directory (the list lib/git.ts uses). */
export function operationIn(gitDir: string): GitOperation | null {
  for (const [marker, what] of OPERATIONS) if (fs.existsSync(path.join(gitDir, marker))) return what;
  return null;
}

export type GitFileKind = 'modified' | 'added' | 'deleted' | 'renamed' | 'copied' | 'type-changed' | 'untracked' | 'conflicted';

export interface GitFileEntry {
  /** Relative to the repository's top level (the project folder), '/'-separated as git writes it. */
  path: string;
  /** git's two-letter code: index then working tree ('.' unchanged), '??' for untracked. */
  status: string;
  kind: GitFileKind;
  staged: boolean;
  unstaged: boolean;
  /** A rename's or copy's original path. */
  from?: string;
  submodule?: boolean;
}

export interface ParsedStatus {
  /** Null when HEAD is detached. */
  branch: string | null;
  detached: boolean;
  /** The full commit id; null before the first commit. */
  head: string | null;
  upstream: string | null;
  /** Counted by git from local refs only (nothing is fetched); null without an upstream. */
  ahead: number | null;
  behind: number | null;
  /** Conflicted and untracked entries are counted only as such. total counts every entry once. */
  counts: { staged: number; unstaged: number; untracked: number; conflicted: number; total: number };
  files: GitFileEntry[];
  filesTruncated: boolean;
}

function kindOf(xy: string): GitFileKind {
  if (xy.includes('R')) return 'renamed';
  if (xy.includes('C')) return 'copied';
  if (xy.includes('A')) return 'added';
  if (xy.includes('D')) return 'deleted';
  if (xy.includes('T')) return 'type-changed';
  return 'modified';
}

/** The first n space-separated fields of a record and the rest, which is the path (a path may hold spaces). */
function fields(record: string, n: number): { head: string[]; rest: string } | undefined {
  const head: string[] = [];
  let at = 0;
  for (let k = 0; k < n; k++) {
    const sp = record.indexOf(' ', at);
    if (sp < 0) return undefined;
    head.push(record.slice(at, sp));
    at = sp + 1;
  }
  return { head, rest: record.slice(at) };
}

const XY_RE = /^[.MTADRCU]{2}$/;
const OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/**
 * `git status --porcelain=v2 --branch -z`: "# branch.*" headers, then "1" (changed), "2" (renamed or copied: the
 * original path is the next record), "u" (unmerged) and "?" (untracked) records. A record this parser does not know is
 * skipped rather than guessed at. At most `limit` files are listed; the counts cover every entry.
 */
export function parseStatusV2(out: string, limit: number): ParsedStatus {
  const recs = out.split('\0');
  const s: ParsedStatus = { branch: null, detached: false, head: null, upstream: null, ahead: null, behind: null, counts: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0, total: 0 }, files: [], filesTruncated: false };
  const add = (e: GitFileEntry) => {
    s.counts.total++;
    if (s.files.length < limit) s.files.push(e);
  };
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i]!;
    if (!r) continue;
    if (r.startsWith('# ')) {
      const sp = r.indexOf(' ', 2);
      const key = sp < 0 ? r.slice(2) : r.slice(2, sp);
      const value = sp < 0 ? '' : r.slice(sp + 1);
      if (key === 'branch.oid') s.head = OID_RE.test(value) ? value : null;
      else if (key === 'branch.head') {
        s.detached = value === '(detached)';
        s.branch = s.detached || !value ? null : value;
      } else if (key === 'branch.upstream') s.upstream = value || null;
      else if (key === 'branch.ab') {
        const m = /^\+(\d+) -(\d+)$/.exec(value);
        if (m) {
          s.ahead = Number(m[1]);
          s.behind = Number(m[2]);
        }
      }
      continue;
    }
    const type = r[0];
    if (type === '1' || type === '2') {
      const f = fields(r, type === '1' ? 8 : 9);
      const xy = f?.head[1] ?? '';
      if (!f || !XY_RE.test(xy) || !f.rest) continue;
      const from = type === '2' ? recs[++i] : undefined;
      const staged = xy[0] !== '.';
      const unstaged = xy[1] !== '.';
      if (staged) s.counts.staged++;
      if (unstaged) s.counts.unstaged++;
      add({ path: f.rest, status: xy, kind: kindOf(xy), staged, unstaged, ...(from ? { from } : {}), ...(f.head[2]?.startsWith('S') ? { submodule: true } : {}) });
    } else if (type === 'u') {
      const f = fields(r, 10);
      const xy = f?.head[1] ?? '';
      if (!f || !XY_RE.test(xy) || !f.rest) continue;
      s.counts.conflicted++;
      add({ path: f.rest, status: xy, kind: 'conflicted', staged: false, unstaged: false, ...(f.head[2]?.startsWith('S') ? { submodule: true } : {}) });
    } else if (type === '?' && r[1] === ' ' && r.length > 2) {
      s.counts.untracked++;
      add({ path: r.slice(2), status: '??', kind: 'untracked', staged: false, unstaged: false });
    }
  }
  s.filesTruncated = s.counts.total > s.files.length;
  return s;
}
