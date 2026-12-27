import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withoutServiceSecrets } from '../lib/service-secrets.js';
import { GIT_READ_ARGS, GIT_READ_ENV, gitExecutable, listFilterOverrides, readsThroughFilters, systemTool } from '../lib/git-safety.js';
import { climbsOut } from '../lib/paths.js';
import { NOTE_EXTS } from './types.js';
import type { VaultCommit, VaultGitState } from '../../shared/vault-changes.js';

/**
 * The vault as a git repository (owner, 2026-11-10: "It should also make a real git commit yes"; push is his own click).
 * When the vault folder is in a git work tree, Vault changes reads like GitHub Desktop (every note that differs from
 * HEAD, each diff from HEAD to the note now) and an approval is ONE commit holding exactly the bytes he approved.
 *
 *  - The approved bytes go into git's object store at the moment of approval (`hash-object -w --stdin`, so the
 *    repository's own clean filters apply), and the commit is built from those blobs in a temporary index made from HEAD.
 *    Whatever is on disk by the time git commits (an agent's write, a hook, a wait behind a push) cannot enter it. His
 *    hooks and signing run as for any commit; the hooks see the temporary index (GIT_INDEX_FILE), which holds HEAD and the
 *    approved notes only. The real index is then brought into line for those paths only; other staged entries stay.
 *  - No `git add`, `-a`, `--amend`, `--no-verify`, force flag, `git init`, config write, branch change or .gitignore. While
 *    a merge, rebase, cherry-pick or revert is in progress nothing is staged or committed.
 *  - Every call is an argument array (never a shell string), with windowsHide and a time limit that ends it whatever holds
 *    its pipes (the process the app started, and what it started, by its PID). Reads take the shared read hardening
 *    (lib/git-safety.ts GIT_READ_ARGS and GIT_READ_ENV: no optional locks, fsmonitor, hooks, signature check, lazy fetch or
 *    transport; S5, 2026-11-20), and those that read file contents run with the repository's own filter drivers emptied
 *    (vaultReadEmptiesFilters). The owner's own acts (storing the approved bytes, the commit, the index, push) keep the
 *    repository's hooks and filters. Paths are literal pathspecs (case-insensitive only where git's tracked spelling is
 *    looked up). The repository-location variables (GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE and the like) never reach a
 *    call from the environment.
 *  - Push is plain `git push --no-follow-tags`, only when the branch has an upstream, and only from the owner's route.
 *    Git may need a sign-in the app does not handle (GIT_TERMINAL_PROMPT=0, GCM_INTERACTIVE=never): that is said.
 */

export interface GitRun { ok: boolean; code: number | null; out: string; buf: Buffer; err: string; timedOut?: boolean; cut?: boolean }
export const GIT_LIMITS = { readMs: 8_000, commitMs: 60_000, pushMs: 120_000, outputBytes: 8 * 1024 * 1024, message: 4000, exitGraceMs: 300, indexTries: 8, indexRetryMs: 250 } as const;

/** The variables that would point git at another repository, index or object store: never taken from the environment. */
const LOCATION_VARS = /^(GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_COMMON_DIR|GIT_OBJECT_DIRECTORY|GIT_ALTERNATE_OBJECT_DIRECTORIES|GIT_NAMESPACE|GIT_PREFIX|GIT_QUARANTINE_PATH|GIT_SUPER_PREFIX|GIT_INTERNAL_SUPER_PREFIX|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+|GIT_IMPLICIT_WORK_TREE|GIT_DISCOVERY_ACROSS_FILESYSTEM)$/i;
/** The environment every git call gets: the service's, without its secrets and without the location variables. */
export function gitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = withoutServiceSecrets(process.env);
  for (const k of Object.keys(env)) if (LOCATION_VARS.test(k)) delete env[k];
  return { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_PAGER: 'cat', LC_ALL: 'C', ...extra };
}

/**
 * Which of the vault's automatic reads run with the repository's own filter drivers emptied (S5, 2026-11-20): the one
 * place this is decided. `status` runs a clean filter on every file whose recorded size or time no longer match, and
 * `cat-file --filters` (headBlobs: HEAD's bytes as a checkout writes them) runs the smudge filter; both run by themselves
 * while Vault changes is open. Both are emptied, as lib/git.ts empties them for a status. The owner may choose to keep
 * the repository's smudge filters for `cat-file`, so a note a repository filter rewrites compares like with like with the
 * bytes on disk again: take the `cat-file` clause out. Either way the owner's own global and system drivers (Git LFS's)
 * are kept (lib/git-safety.ts filterOverridesFrom), and line endings (core.autocrlf, core.eol, the text and eol
 * attributes) are git's own conversion, not a filter driver, so they apply as before.
 */
export function vaultReadEmptiesFilters(args: readonly string[]): boolean {
  const sub = args.find((a) => !a.startsWith('-'));
  return readsThroughFilters(args) || (sub === 'cat-file' && args.includes('--filters'));
}

/** The `-c` settings one read runs with: the repository's own filter drivers emptied where vaultReadEmptiesFilters says so,
 * else none. undefined: they could not be listed, so the read must not run. */
async function readFilters(top: string, args: readonly string[]): Promise<readonly string[] | undefined> {
  if (!vaultReadEmptiesFilters(args)) return [];
  return listFilterOverrides(async (list) => {
    const r = await runGit(top, [...list], { timeoutMs: GIT_LIMITS.readMs, readOnly: true, filters: [] });
    return { code: r.code, out: r.buf.toString('utf8'), truncated: !!r.cut };
  });
}

/**
 * Runs git in `cwd` with a hard time limit; never throws, and always settles: when git exits (a hook's background process
 * may hold its pipes open), and at the time limit whatever the pipes do. Output is gathered as bytes and decoded once.
 * `readOnly`: the shared read hardening, and for a read that goes through filters the repository's own drivers emptied
 * (`filters`, when the caller listed them already for the same kind of read).
 */
export async function runGit(cwd: string, args: string[], opts: { timeoutMs: number; readOnly?: boolean; literal?: boolean; input?: Buffer | string; env?: Record<string, string>; filters?: readonly string[] }): Promise<GitRun> {
  let filters: readonly string[] = [];
  if (opts.readOnly) {
    const emptied = opts.filters ?? await readFilters(cwd, args);
    if (!emptied) return { ok: false, code: null, out: '', buf: Buffer.alloc(0), err: 'The repository\'s filter drivers could not be listed, so git did not run.' };
    filters = emptied;
  }
  return spawnGit(cwd, [...(opts.readOnly ? GIT_READ_ARGS : []), ...(opts.literal === false ? [] : ['--literal-pathspecs']), ...filters, ...args], opts);
}

function spawnGit(cwd: string, full: string[], opts: { timeoutMs: number; readOnly?: boolean; input?: Buffer | string; env?: Record<string, string> }): Promise<GitRun> {
  return new Promise((resolve) => {
    // git by its absolute path, never a git.exe that reached the vault folder (a synced vault; lib/git-safety.ts)
    const exe = gitExecutable();
    if (!exe) { resolve({ ok: false, code: null, out: '', buf: Buffer.alloc(0), err: 'git was not found on an absolute PATH entry.' }); return; }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(exe, full, { cwd, windowsHide: true, stdio: [opts.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'], env: gitEnv({ ...(opts.readOnly ? GIT_READ_ENV : {}), ...opts.env }) });
    } catch (error) {
      resolve({ ok: false, code: null, out: '', buf: Buffer.alloc(0), err: (error as Error).message });
      return;
    }
    const outs: Buffer[] = [], errs: Buffer[] = [];
    let outBytes = 0, errBytes = 0, done = false, timedOut = false, cut = false, exitTimer: NodeJS.Timeout | undefined, arrivals = 0;
    child.stdout?.on('data', (d: Buffer) => { arrivals++; if (!cut && outBytes + d.length <= GIT_LIMITS.outputBytes) { outs.push(d); outBytes += d.length; } else cut = true; });
    child.stderr?.on('data', (d: Buffer) => { arrivals++; if (errBytes < 256 * 1024) { errs.push(d); errBytes += d.length; } });
    const finish = (code: number | null, error?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (exitTimer) clearTimeout(exitTimer);
      child.stdout?.destroy();
      child.stderr?.destroy();
      const buf = Buffer.concat(outs), err = Buffer.concat(errs).toString('utf8');
      // output over the limit is never reported as a success: the caller would act on part of it
      resolve({ ok: !error && !timedOut && !cut && code === 0, code, out: buf.toString('utf8').replace(/\r?\n$/, ''), buf, err: (error ? error.message : timedOut ? `git did not finish within ${Math.round(opts.timeoutMs / 1000)} s and was stopped.` : cut ? `git printed more than ${Math.round(GIT_LIMITS.outputBytes / 1048576)} MB, more than Lattice Aspect reads.` : err).trim(), ...(timedOut ? { timedOut } : {}), ...(cut ? { cut } : {}) });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      // the process the app started, and what it started (a hook, ssh, a credential helper), by its PID
      if (process.platform === 'win32' && child.pid) spawnSync(systemTool('taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
      else child.kill('SIGKILL');
      finish(null);
    }, opts.timeoutMs);
    child.on('error', (error) => finish(null, error));
    child.on('close', (code) => finish(code));
    // git has ended; a process it started may still hold the pipes, so wait a moment for the last output, and settle only
    // after a turn of the event loop that read nothing more (a busy thread may still have git's output to read)
    child.on('exit', (code) => {
      const settle = () => {
        const seen = arrivals;
        setImmediate(() => setImmediate(() => { if (arrivals === seen) finish(code); else exitTimer = setTimeout(settle, 20); }));
      };
      exitTimer = setTimeout(settle, GIT_LIMITS.exitGraceMs);
    });
    if (opts.input !== undefined) { child.stdin?.on('error', () => undefined); child.stdin?.end(opts.input); }
  });
}

const clip = (s: string) => s.slice(0, GIT_LIMITS.message);
/** Git's own words for a refusal: what it printed, else that it gave none. */
const said = (r: GitRun) => clip((r.err || r.out).trim() || `git ended with code ${r.code ?? 'none'} and said nothing.`);
const SIGN_IN = /authentication failed|could not read (username|password)|terminal prompts disabled|permission denied \(publickey|support for password authentication|logon failed|credential/i;
const real = (p: string) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
const CASELESS = process.platform === 'win32' || process.platform === 'darwin';
const sameDir = (a: string, b: string) => { const x = real(a), y = real(b); return CASELESS ? x.toLowerCase() === y.toLowerCase() : x === y; };
const read = (top: string, args: string[], extra: { literal?: boolean; input?: Buffer | string; filters?: readonly string[] } = {}) => runGit(top, args, { timeoutMs: GIT_LIMITS.readMs, readOnly: true, ...extra });
export const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/**
 * A note path as a record or a request spells it, safe to look up: relative, forward slashes, no drive, no network or
 * device spelling (\\host\share, \\?\, C:x), no colon, no empty, "." or ".." part. Checked before the filesystem or git is asked anything
 * about the path; one that fails is never looked up (the note reads as unreadable).
 */
export function plainNotePath(p: string): boolean {
  if (typeof p !== 'string' || !p || p.length > 1024 || [...p].some((c) => c.charCodeAt(0) < 32)) return false;
  const s = p.replace(/\\/g, '/');
  if (s.startsWith('/') || s.includes(':')) return false;
  return s.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

/** A vault note's path as git names it from the top level (forward slashes), or undefined when it lies outside it. */
export function repoPath(top: string, vaultRoot: string, notePath: string): string | undefined {
  const rel = path.relative(real(top), path.join(real(vaultRoot), ...notePath.split('/')));
  if (!rel || climbsOut(rel) || path.isAbsolute(rel)) return undefined;
  return rel.split(path.sep).join('/');
}

/**
 * Where the vault lies in git. The vault folder may be the work tree's top level, or lie inside a repository that already
 * holds it: HEAD exists and something under the vault folder is tracked. Never a repository whose top level is the home
 * folder or a drive's root while the vault only lies inside it, nor one that has no commit yet or tracks nothing of the
 * vault: such a repository is usually a stray `git init`, and its first commit would be the app's. Then `outside` names it
 * and why, and nothing is committed.
 */
export async function vaultRepo(vaultRoot: string): Promise<{ top?: string; prefix?: string; outside?: string; why?: string }> {
  if (!vaultRoot || !fs.existsSync(vaultRoot)) return {};
  const r = await read(vaultRoot, ['rev-parse', '--show-toplevel']);
  if (!r.ok || !r.out) return {};
  const top = path.resolve(r.out);
  if (sameDir(top, vaultRoot)) return { top, prefix: '' };
  const t = real(top);
  if (sameDir(top, os.homedir())) return { outside: top, why: 'its top folder is your home folder' };
  if (sameDir(t, path.parse(t).root)) return { outside: top, why: 'its top folder is the root of a drive' };
  const prefix = repoPath(top, vaultRoot, '') ?? path.relative(t, real(vaultRoot)).split(path.sep).join('/');
  const head = await read(top, ['rev-parse', '--verify', '-q', 'HEAD']);
  if (!head.ok || !head.out) return { outside: top, why: 'it has no commit yet' };
  const tracked = await read(top, ['ls-tree', '--name-only', 'HEAD', '--', prefix]);
  if (!tracked.ok || !tracked.out.trim()) return { outside: top, why: 'it tracks nothing in the vault folder' };
  return { top, prefix };
}

/** The top level the app commits to, or undefined (not in a repository, or only inside one it does not commit to). */
export async function vaultTop(vaultRoot: string): Promise<string | undefined> {
  return (await vaultRepo(vaultRoot)).top;
}

async function inProgress(top: string): Promise<string | undefined> {
  for (const [file, what] of [['MERGE_HEAD', 'a merge'], ['rebase-merge', 'a rebase'], ['rebase-apply', 'a rebase'], ['CHERRY_PICK_HEAD', 'a cherry-pick'], ['REVERT_HEAD', 'a revert'], ['BISECT_LOG', 'a bisect']] as const) {
    const at = await read(top, ['rev-parse', '--git-path', file]);
    if (at.ok && fs.existsSync(path.resolve(top, at.out))) return what;
  }
  return undefined;
}

/** The repository state the panel shows: read-only, bounded calls. `ours`: the commits this panel made (by hash). */
export async function vaultGitState(vaultRoot: string | null, ours: ReadonlySet<string> = new Set()): Promise<VaultGitState> {
  if (!vaultRoot) return { repo: false };
  const where = await vaultRepo(vaultRoot);
  if (where.outside) return { repo: false, outside: where.outside, ...(where.why ? { outsideWhy: where.why } : {}) };
  const top = where.top;
  if (!top) return { repo: false };
  const branch = await read(top, ['symbolic-ref', '--short', '-q', 'HEAD']);
  const head = await read(top, ['rev-parse', '--verify', '-q', 'HEAD']);
  const upstream = branch.ok ? await read(top, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']) : undefined;
  let ahead: number | undefined, behind: number | undefined, foreign: number | undefined;
  if (upstream?.ok && upstream.out) {
    const counts = await read(top, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}']);
    const m = counts.ok ? /^(\d+)\s+(\d+)$/.exec(counts.out.trim()) : null;
    if (m) { ahead = Number(m[1]); behind = Number(m[2]); }
    if (ahead) {
      const list = await read(top, ['rev-list', '--max-count=1000', '@{upstream}..HEAD']);
      foreign = list.ok ? list.out.split(/\r?\n/).filter((h) => h && !ours.has(h.trim())).length : ahead;
    }
  }
  const busy = await inProgress(top);
  return {
    repo: true, top, topIsVault: where.prefix === '',
    ...(branch.ok && branch.out ? { branch: branch.out } : { detached: true }),
    ...(head.ok && head.out ? { head: head.out.slice(0, 12) } : { unborn: true }),
    ...(upstream?.ok && upstream.out ? { upstream: upstream.out, ahead: ahead ?? 0, behind: behind ?? 0, ...(foreign ? { pushForeign: foreign } : {}) } : {}),
    ...(busy ? { inProgress: busy } : {}),
  };
}

const isNote = (vaultRel: string) => { const segs = vaultRel.split('/'); return !segs.some((s) => s.startsWith('.')) && NOTE_EXTS.includes(path.extname(segs[segs.length - 1] ?? '').toLowerCase()); };

/** A note under the vault that differs from HEAD: its path from the top level and from the vault, and how. */
export interface RepoChange { repoPath: string; path: string; xy: string; conflicted: boolean }

/** Every note under the vault folder that differs from HEAD (staged or not, new, changed or removed), from `git status -z`. */
export async function repoChanges(top: string, prefix: string): Promise<{ changes: RepoChange[]; error?: string }> {
  const r = await read(top, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', ...(prefix ? ['--', prefix] : [])]);
  if (!r.ok) return { changes: [], error: said(r) };
  const out: RepoChange[] = [];
  const entries = r.buf.toString('utf8').split('\0').filter(Boolean);
  for (const e of entries) {
    const xy = e.slice(0, 2), p = e.slice(3);
    const vaultRel = prefix ? (p.toLowerCase().startsWith(`${prefix.toLowerCase()}/`) ? p.slice(prefix.length + 1) : undefined) : p;
    if (!vaultRel || !isNote(vaultRel)) continue;
    out.push({ repoPath: p, path: vaultRel, xy, conflicted: /U/.test(xy) || xy === 'AA' || xy === 'DD' });
  }
  return { changes: out };
}

/** Which of these paths git tracks (lower case), or undefined when git could not say. */
export async function trackedPaths(top: string, repoPaths: string[]): Promise<Set<string> | undefined> {
  if (!repoPaths.length) return new Set();
  const r = await read(top, ['ls-files', '-z', '--cached', '--', ...repoPaths]);
  return r.ok ? new Set(r.buf.toString('utf8').split('\0').filter(Boolean).map((p) => p.toLowerCase())) : undefined;
}

/** What HEAD holds for a path: its blob, and (when asked for) its bytes as a checkout writes them. */
export interface HeadEntry { oid: string; bytes?: Buffer }

/** Checkout forms already read, by repository, blob, path and conversion settings (a blob's form is fixed for those). */
const checkoutForms = new Map<string, Buffer>();
const CHECKOUT_FORMS_MAX = 400;
/** A blob's bytes as a checkout writes them: line endings and, as vaultReadEmptiesFilters decides, filter drivers. */
const CHECKOUT_FORM: readonly string[] = ['cat-file', '--filters'];

/**
 * What HEAD holds for each path (null: not in HEAD), and for the paths in `want` its bytes as a checkout writes them (line
 * endings; the owner's own smudge filters, the repository's as vaultReadEmptiesFilters decides), so they compare like with
 * like with the bytes on disk and the app's kept versions. Paths go to
 * git on stdin, never the command line. Undefined when git could not say, or said less than it was asked.
 */
export async function headBlobs(top: string, repoPaths: string[], want: ReadonlySet<string> = new Set(repoPaths)): Promise<Map<string, HeadEntry | null> | undefined> {
  const out = new Map<string, HeadEntry | null>();
  const asked = repoPaths.filter((p) => !/[\r\n]/.test(p));
  if (!asked.length) return out;
  // which blob HEAD holds for each path: with the default format the whole line is the object name, spaces and all
  const ids = await read(top, ['cat-file', '--batch-check'], { input: asked.map((p) => `HEAD:${p}\n`).join('') });
  if (!ids.ok) return undefined;
  const lines = ids.buf.toString('utf8').split('\n');
  if (lines.length < asked.length) return undefined;
  for (const [i, p] of asked.entries()) {
    const line = lines[i]!, m = /^([0-9a-f]{40,64}) (\w+) \d+$/.exec(line);
    if (!m) { if (line !== `HEAD:${p} missing`) return undefined; out.set(p, null); continue; }
    out.set(p, m[2] === 'blob' ? { oid: m[1]! } : null);
  }
  const queue = asked.filter((p) => want.has(p) && out.get(p));
  if (!queue.length) return out;
  // one `cat-file --filters` per blob: in batch mode git prints each blob's size before the filters ran, so its output cannot
  // be split safely. At most four at once, and a form read once is kept while the conversion settings hold
  const conf = await read(top, ['config', '-z', '--get-regexp', '^core\\.(autocrlf|eol|safecrlf|bigfilethreshold)$']);
  // the repository's filter drivers as these reads take them (vaultReadEmptiesFilters), listed once for them all
  const filters = await readFilters(top, CHECKOUT_FORM);
  if (!filters) return undefined;
  let failed = false;
  const work = async () => {
    for (let p = queue.shift(); p !== undefined && !failed; p = queue.shift()) {
      const e = out.get(p)!, key = `${top}\0${e.oid}\0${p}\0${conf.out}\0${filters.join('\0')}`;
      let bytes = checkoutForms.get(key);
      if (!bytes) {
        const r = await read(top, [...CHECKOUT_FORM, `--path=${p}`, e.oid], { filters });
        if (!r.ok) { failed = true; return; }
        bytes = r.buf;
        checkoutForms.set(key, bytes);
        if (checkoutForms.size > CHECKOUT_FORMS_MAX) checkoutForms.delete(checkoutForms.keys().next().value!);
      }
      e.bytes = bytes;
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, work));
  return failed ? undefined : out;
}

/** A blob's bytes by its id (History shows what an approval committed, exactly). */
export async function blobBytes(top: string, oid: string): Promise<Buffer | undefined> {
  if (!/^[0-9a-f]{40,64}$/.test(oid)) return undefined;
  const r = await read(top, ['cat-file', 'blob', oid]);
  return r.ok && !r.cut ? r.buf : undefined;
}

/**
 * When each path was last committed (ms), by anyone and by anyone but this panel (`ours`, the
 * hashes of its commits), from one bounded `git log`; a path not seen in it reads as never.
 */
export async function commitTimes(top: string, repoPaths: string[], ours: ReadonlySet<string>): Promise<Map<string, { any: number; foreign: number }>> {
  const any = new Map<string, number>(), foreign = new Map<string, number>();
  if (repoPaths.length) {
    const r = await read(top, ['log', '-n', '400', '--no-renames', '--format=%x01%H %ct', '--name-only', '-z', '--', ...repoPaths]);
    if (r.ok) {
      const want = new Set(repoPaths.map((p) => p.toLowerCase()));
      let when = 0, mine = false;
      for (const part of r.buf.toString('utf8').split(/\0/)) {
        for (const piece of part.split('\n')) {
          const s = piece.trim();
          if (!s) continue;
          if (s.startsWith('\x01')) { const [hash, ct] = s.slice(1).split(' '); when = Number(ct) * 1000; mine = ours.has(hash ?? ''); continue; }
          const k = s.toLowerCase();
          if (!want.has(k)) continue;
          if (!any.has(k)) any.set(k, when);
          if (!mine && !foreign.has(k)) foreign.set(k, when);
        }
      }
    }
  }
  return new Map(repoPaths.map((p) => [p, { any: any.get(p.toLowerCase()) ?? 0, foreign: foreign.get(p.toLowerCase()) ?? 0 }]));
}

/** The spelling git tracks for a path (a case-only rename on Windows keeps the old one in the index), else the path as given. */
export async function trackedSpelling(top: string, repoPath: string): Promise<string> {
  const magic = `:(literal,icase)${repoPath}`;
  for (const args of [['ls-files', '-z', '--cached', '--', magic], ['ls-tree', '-z', '-r', '--name-only', 'HEAD', '--', magic]]) {
    const r = await read(top, args, { literal: false });
    const hit = r.ok ? r.buf.toString('utf8').split('\0').find((p) => p && p.toLowerCase() === repoPath.toLowerCase()) : undefined;
    if (hit) return hit;
  }
  return repoPath;
}

/** Puts the approved bytes into git's object store now, through the repository's own clean filters; returns the blob id. */
export async function storeBlob(top: string, repoPath: string, bytes: Buffer): Promise<string> {
  const r = await runGit(top, ['hash-object', '-w', '--stdin', `--path=${repoPath}`], { timeoutMs: GIT_LIMITS.commitMs, input: bytes });
  if (!r.ok || !/^[0-9a-f]{40,64}$/.test(r.out.trim())) throw new Error(`git could not keep the approved text of ${repoPath}: ${said(r)}`);
  return r.out.trim();
}

/** The blob id HEAD holds for a path, or null. */
export async function headBlobId(top: string, repoPath: string): Promise<{ oid: string; mode: string } | null> {
  const r = await read(top, ['ls-tree', '-z', 'HEAD', '--', repoPath]);
  const m = r.ok ? /^(\d{6}) blob ([0-9a-f]+)\t/.exec(r.buf.toString('utf8')) : null;
  return m ? { mode: m[1]!, oid: m[2]! } : null;
}

/** The index entry (stage 0) git holds for a path: its blob id, or null when there is none. */
async function indexBlobId(top: string, repoPath: string): Promise<string | null | undefined> {
  const r = await read(top, ['ls-files', '-s', '-z', '--', repoPath]);
  if (!r.ok) return undefined;
  const m = /^\d{6} ([0-9a-f]+) 0\t/.exec(r.buf.toString('utf8'));
  return m ? m[1]! : null;
}

/** Sets the real index for one path to what HEAD holds, retrying a short bounded while another program holds the index. */
async function indexFromHead(top: string, repoPath: string): Promise<GitRun> {
  let last: GitRun | undefined;
  for (let i = 0; i < GIT_LIMITS.indexTries; i++) {
    const held = await headBlobId(top, repoPath);
    last = held ? await runGit(top, ['update-index', '--add', '--cacheinfo', `${held.mode},${held.oid},${repoPath}`], { timeoutMs: GIT_LIMITS.readMs }) : await runGit(top, ['update-index', '--force-remove', '--', repoPath], { timeoutMs: GIT_LIMITS.readMs });
    if (last.ok) return last;
    await new Promise((r) => setTimeout(r, GIT_LIMITS.indexRetryMs));
  }
  return last!;
}

/**
 * ONE commit holding exactly these blobs (null: the note is removed), built in a temporary index made from HEAD, so the
 * commit holds what he approved whatever is on disk now. Hooks and signing run as usual. Refused, before anything is
 * staged: a merge, rebase, cherry-pick, revert or bisect in progress, a detached HEAD, and a note HEAD no longer holds as it
 * did when he approved it (`beforeBlob`: committed elsewhere since, so this commit would take it back). After the commit:
 * what HEAD holds is compared with what he approved (a hook may have staged more), and the real index is set for those
 * paths only to what HEAD holds, retried a short while if another program holds it. Nothing differs: no commit is needed.
 */
export async function commitBlobs(vaultRoot: string, notes: Array<{ repoPath: string; blob: string | null; beforeBlob?: string | null }>, subject: string, body: string | undefined, now: () => string = () => new Date().toISOString()): Promise<VaultCommit> {
  const where = await vaultRepo(vaultRoot);
  const top = where.top;
  if (!top) return { state: 'failed', at: now(), message: where.outside ? `The vault lies inside the git repository at ${where.outside}, but ${where.why}, so Lattice Aspect does not commit there. Nothing was committed.` : 'The vault folder is no longer in a git repository, so nothing was committed.' };
  const busy = await inProgress(top);
  if (busy) return { state: 'failed', at: now(), message: `${busy[0]!.toUpperCase()}${busy.slice(1)} is in progress in the repository, so nothing was staged or committed. Finish or abort it in your git tool, then commit again.` };
  const branch = await read(top, ['symbolic-ref', '-q', 'HEAD']);
  if (!branch.ok || !branch.out) return { state: 'failed', at: now(), message: 'HEAD is detached (on no branch), so a commit would belong to no branch and switching back would leave it behind. Nothing was committed. Check out your branch in your git tool, then commit again.' };
  if (!notes.length) return { state: 'none-needed', at: now() };
  const odd = notes.find((n) => !plainNotePath(n.repoPath));
  if (odd) return { state: 'failed', at: now(), message: `${odd.repoPath} is not a plain path inside the repository, so it was not looked up and nothing was committed.` };
  const items = await Promise.all(notes.map(async (n) => ({ ...n, repoPath: await trackedSpelling(top, n.repoPath) })));
  // a note committed elsewhere since he approved it (in GitHub Desktop, say): committing now would take it back
  const moved: string[] = [];
  for (const n of items) if (n.beforeBlob !== undefined && ((await headBlobId(top, n.repoPath))?.oid ?? null) !== n.beforeBlob) moved.push(n.repoPath);
  if (moved.length) {
    const one = moved.length === 1;
    return { state: 'stale', at: now(), paths: moved, message: `${moved.join(', ')} ${one ? 'was' : 'were'} committed elsewhere since you approved ${one ? 'it' : 'them'}, so this commit would take ${one ? 'it' : 'them'} back to what you approved then and remove what was committed since. Nothing was committed; ${one ? 'it is' : 'they are'} listed under Changes for you to look at again.` };
  }
  const gitPath = await read(top, ['rev-parse', '--git-path', `vault-changes-${randomBytes(6).toString('hex')}.index`]);
  if (!gitPath.ok) return { state: 'failed', at: now(), message: said(gitPath) };
  const tmp = path.resolve(top, gitPath.out.trim());
  const withTmp = { GIT_INDEX_FILE: tmp };
  const step = (args: string[], timeoutMs: number = GIT_LIMITS.readMs) => runGit(top, args, { timeoutMs, env: withTmp });
  try {
    const head = await read(top, ['rev-parse', '--verify', '-q', 'HEAD']);
    const base = await step(head.ok && head.out ? ['read-tree', 'HEAD'] : ['read-tree', '--empty']);
    if (!base.ok) return { state: 'failed', at: now(), message: said(base) };
    for (const n of items) {
      const was = await headBlobId(top, n.repoPath);
      const r = n.blob ? await step(['update-index', '--add', '--cacheinfo', `${was?.mode === '100755' ? '100755' : '100644'},${n.blob},${n.repoPath}`]) : await step(['update-index', '--force-remove', '--', n.repoPath]);
      if (!r.ok) return { state: 'failed', at: now(), message: said(r) };
    }
    if (head.ok && head.out) {
      const same = await step(['diff-index', '--cached', '--quiet', 'HEAD']);
      if (same.ok) return { state: 'none-needed', at: now() };
    } else {
      const any = await step(['ls-files', '-z']);
      if (any.ok && !any.out) return { state: 'none-needed', at: now() };
    }
    const commit = await step(['commit', '--quiet', '-m', subject, ...(body ? ['-m', body] : [])], GIT_LIMITS.commitMs);
    if (!commit.ok) return { state: 'failed', at: now(), message: said(commit) };
    const hash = (await read(top, ['rev-parse', 'HEAD'])).out.trim();
    // what HEAD holds now, against what he approved: a pre-commit hook that stages files puts more into the commit
    const differs: string[] = [];
    for (const n of items) if (((await headBlobId(top, n.repoPath))?.oid ?? null) !== n.blob) differs.push(n.repoPath);
    // the real index for these paths only, set to what HEAD holds: whatever else is staged stays staged
    const pending: string[] = [], refusals: string[] = [];
    for (const n of items) { const r = await indexFromHead(top, n.repoPath); if (!r.ok) { pending.push(n.repoPath); refusals.push(said(r)); } }
    const warn = [
      differs.length ? `The commit holds more than you approved for ${differs.join(', ')}: a pre-commit hook changed ${differs.length === 1 ? 'it' : 'them'} while git committed. HEAD holds the hook's version; the diff in History is what you approved.` : '',
      pending.length ? `Git's index could not be set for ${pending.join(', ')} (another program held it: ${refusals[0]}). Until it is, a commit made in GitHub Desktop or a terminal would take ${pending.length === 1 ? 'that note' : 'those notes'} back to the version before this commit. Finish it from History.` : '',
    ].filter(Boolean).join(' ');
    return { state: 'committed', at: now(), hash, paths: items.map((n) => n.repoPath), ...(differs.length ? { differs } : {}), ...(pending.length ? { indexPending: pending } : {}), ...(warn ? { warning: warn } : {}) };
  } finally {
    for (const f of [tmp, `${tmp}.lock`]) fs.rmSync(f, { force: true });
  }
}

/**
 * Finishes what a commit could not: sets the real index for these paths to what HEAD holds, but only where the index still
 * holds the version before the commit (`beforeBlob`); a path something else was staged for since is left as it is.
 */
export async function finishIndex(vaultRoot: string, items: Array<{ repoPath: string; beforeBlob: string | null }>): Promise<{ done: string[]; left: Array<{ path: string; why: string }> }> {
  const top = await vaultTop(vaultRoot);
  if (!top) return { done: [], left: items.map((n) => ({ path: n.repoPath, why: 'The vault folder is not a git repository Lattice Aspect commits to now.' })) };
  const done: string[] = [], left: Array<{ path: string; why: string }> = [];
  for (const n of items) {
    if (!plainNotePath(n.repoPath)) { left.push({ path: n.repoPath, why: 'Not a plain path inside the repository.' }); continue; }
    const p = await trackedSpelling(top, n.repoPath), at = await indexBlobId(top, p), headNow = (await headBlobId(top, p))?.oid ?? null;
    if (at === headNow) { done.push(p); continue; }
    if (at === undefined || at !== n.beforeBlob) { left.push({ path: p, why: 'Its index entry changed since the commit (something else was staged for it), so it was left as it is.' }); continue; }
    const r = await indexFromHead(top, p);
    if (r.ok) done.push(p); else left.push({ path: p, why: said(r) });
  }
  return { done, left };
}

/** Plain `git push` of the current branch to its upstream: the owner's own click. */
export async function pushVault(vaultRoot: string | null): Promise<{ ok: boolean; message: string; signIn?: boolean }> {
  const state = await vaultGitState(vaultRoot);
  if (!state.repo) return { ok: false, message: 'The vault folder is not a git repository Lattice Aspect commits to, so there is nothing to push.' };
  if (!state.upstream) return { ok: false, message: 'This branch has no upstream to push to. Set one in GitHub Desktop or a terminal first.' };
  const r = await runGit(state.top!, ['push', '--no-follow-tags'], { timeoutMs: GIT_LIMITS.pushMs });
  if (r.ok) return { ok: true, message: clip((r.err || r.out).trim() || 'Pushed.') };
  const message = said(r), signIn = SIGN_IN.test(message);
  return { ok: false, message: signIn ? `${message}\n\nGit needs a sign-in for this remote, which Lattice Aspect does not handle. Push from GitHub Desktop or a terminal.` : message, ...(signIn ? { signIn } : {}) };
}
