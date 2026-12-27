import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { assertProcessScopeOpen, trackProcess } from '../lib/process-scope.js';
import { withoutServiceSecrets } from '../lib/service-secrets.js';
import { FILTER_LIST_ARGS, FILTER_LIST_UNSCOPED_ARGS, GIT_READ_ARGS, GIT_READ_ENV, GIT_USAGE_EXIT, filterOverridesFrom, gitExecutable, readsThroughFilters } from '../lib/git-safety.js';
import { endOwnedChild } from '../providers/common.js';
import { redactSecrets } from '../agents/redact.js';
import { pathKey } from './paths.js';

/**
 * Git as corroboration only. `git status` shows which files differ from HEAD right now; it cannot say who changed
 * them, so a change it shows is never attributed to an agent unless that agent's own record already says it changed the
 * file (and even then the diff may hold other people's changes too). Reads are asynchronous, read-only
 * (--no-optional-locks, no index refresh), bounded, at most one per working tree every 20 seconds, and only for working
 * trees with recent activity or a page asking about them. Processes are owned by the service and stopped on Quit.
 * The working trees are agents' folders, which the app did not make: git runs by its absolute path, without the
 * service's own keys in its environment, and nothing the repository's config names may run (security review 6.3, M1 and
 * L3; lib/git-safety.ts): before a status or a diff its own filter drivers are emptied.
 */

const STATUS_EVERY_MS = 20_000;
const STATUS_TIMEOUT_MS = 10_000;
const MAX_STATUS_BYTES = 2 * 1024 * 1024;
const MAX_DIFF_BYTES = 256 * 1024;
const MAX_DIFF_LINES = 400;

export async function gitAsync(cwd: string, args: string[], opts: { timeoutMs?: number; maxBytes?: number } = {}): Promise<{ ok: boolean; out: string; truncated: boolean }> {
  const exe = gitExecutable();
  if (!exe) return { ok: false, out: '', truncated: false };
  let filters: string[] = [];
  if (readsThroughFilters(args)) {
    let listed = await spawnGit(exe, cwd, FILTER_LIST_ARGS, { timeoutMs: opts.timeoutMs, maxBytes: 1024 * 1024 }), scoped = true;
    if (listed.code === GIT_USAGE_EXIT) { listed = await spawnGit(exe, cwd, FILTER_LIST_UNSCOPED_ARGS, { timeoutMs: opts.timeoutMs, maxBytes: 1024 * 1024 }); scoped = false; }
    const emptied = listed.truncated ? undefined : filterOverridesFrom(listed, scoped);
    if (!emptied) return { ok: false, out: '', truncated: false };
    filters = emptied;
  }
  const r = await spawnGit(exe, cwd, [...filters, ...args], opts);
  return { ok: r.code === 0 || r.truncated, out: r.out, truncated: r.truncated };
}

/** One git process, read-only and bounded, owned by the service's process scope. code: its exit code, null when it could not
 * start, ran over its time limit or was stopped. */
function spawnGit(exe: string, cwd: string, args: readonly string[], opts: { timeoutMs?: number; maxBytes?: number } = {}): Promise<{ code: number | null; out: string; truncated: boolean }> {
  return new Promise((resolve) => {
    try {
      assertProcessScopeOpen();
    } catch {
      return resolve({ code: null, out: '', truncated: false });
    }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(exe, [...GIT_READ_ARGS, ...args], { cwd, windowsHide: true, env: { ...withoutServiceSecrets(process.env), ...GIT_READ_ENV, GIT_PAGER: 'cat', LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      return resolve({ code: null, out: '', truncated: false });
    }
    trackProcess(child, () => endOwnedChild(child));
    const chunks: Buffer[] = [];
    let bytes = 0;
    let truncated = false;
    let done = false;
    const max = opts.maxBytes ?? MAX_STATUS_BYTES;
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, out: Buffer.concat(chunks).toString('utf8'), truncated });
    };
    const timer = setTimeout(() => {
      endOwnedChild(child);
      finish(null);
    }, opts.timeoutMs ?? STATUS_TIMEOUT_MS);
    timer.unref?.();
    child.stdout!.on('data', (d: Buffer) => {
      if (truncated) return;
      if (bytes + d.length > max) {
        chunks.push(d.subarray(0, max - bytes));
        truncated = true;
        endOwnedChild(child);
        finish(null);
        return;
      }
      chunks.push(d);
      bytes += d.length;
    });
    child.stderr!.on('data', () => undefined);
    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code));
  });
}

export interface TreeStatus {
  root: string;
  checkedAt: string;
  ok: boolean;
  /** case-folded relative path → porcelain code and the path as git wrote it */
  entries: Map<string, { code: string; rel: string }>;
  truncated: boolean;
}

/** Porcelain v1 with -z: "XY path\0", and renames and copies carry the original path as the next entry. */
export function parsePorcelain(out: string): Map<string, { code: string; rel: string }> {
  const entries = new Map<string, { code: string; rel: string }>();
  const parts = out.split('\0').filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    if (p.length < 4) continue;
    const code = p.slice(0, 2).trim() || '?';
    const rel = p.slice(3).replace(/\/$/, '');
    entries.set(pathKey(rel), { code, rel });
    if (p[0] === 'R' || p[0] === 'C') i++;
    if (entries.size >= 5000) break;
  }
  return entries;
}

export class WorkingTreeObserver {
  private readonly trees = new Map<string, TreeStatus>();
  private readonly pending = new Map<string, Promise<void>>();

  status(root: string): TreeStatus | undefined {
    return this.trees.get(pathKey(root));
  }

  /** Refresh one working tree's status if it is older than 20 s. Never throws; a failure is recorded as such. */
  refresh(root: string): Promise<void> {
    const key = pathKey(root);
    const cur = this.trees.get(key);
    if (cur && Date.now() - Date.parse(cur.checkedAt) < STATUS_EVERY_MS) return Promise.resolve();
    const running = this.pending.get(key);
    if (running) return running;
    const work = (async () => {
      const r = await gitAsync(root, ['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=dirty']);
      this.trees.set(key, { root, checkedAt: new Date().toISOString(), ok: r.ok, entries: r.ok ? parsePorcelain(r.out) : new Map(), truncated: r.truncated });
      if (this.trees.size > 64) this.trees.delete(this.trees.keys().next().value!);
    })().finally(() => this.pending.delete(key));
    this.pending.set(key, work);
    return work;
  }

  /** The file's state in the last status read, by its path relative to the working tree. */
  stateOf(root: string, rel: string): 'changed' | 'clean' | 'untracked' | 'unknown' {
    const t = this.trees.get(pathKey(root));
    if (!t || !t.ok || t.truncated) return 'unknown';
    const e = t.entries.get(pathKey(rel));
    if (!e) {
      // an untracked folder is listed once ("?? dir"): a file inside it is untracked too
      for (const [k, v] of t.entries) if (v.code === '??' && pathKey(rel).startsWith(`${k}/`)) return 'untracked';
      return 'clean';
    }
    return e.code === '??' ? 'untracked' : 'changed';
  }

  /** Changed files with their modification time (stat only), for "changed recently, by no observed agent". */
  changedFiles(root: string, limit = 400): Array<{ rel: string; path: string; code: string; mtimeMs?: number }> {
    const t = this.trees.get(pathKey(root));
    if (!t?.ok) return [];
    const out: Array<{ rel: string; path: string; code: string; mtimeMs?: number }> = [];
    for (const { code, rel } of t.entries.values()) {
      if (out.length >= limit) break;
      const abs = path.join(root, ...rel.split('/'));
      let mtimeMs: number | undefined;
      try {
        const st = fs.statSync(abs);
        mtimeMs = st.isFile() ? st.mtimeMs : undefined;
        if (!st.isFile()) continue; // a whole untracked folder: not one file
      } catch {
        mtimeMs = undefined; // deleted
      }
      out.push({ rel, path: abs, code, ...(mtimeMs !== undefined ? { mtimeMs } : {}) });
    }
    return out;
  }

  /** The current uncommitted diff of one file, bounded and redacted. */
  async diff(root: string, rel: string): Promise<{ state: 'changed' | 'clean' | 'untracked' | 'unavailable'; text?: string; truncated?: boolean }> {
    // a submodule is never entered: its own status and diff would run with its own config (review of 2026-11-11, item 1)
    const st = await gitAsync(root, ['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=dirty', '--', rel], { maxBytes: 64 * 1024 });
    if (!st.ok) return { state: 'unavailable' };
    const entry = [...parsePorcelain(st.out).values()][0];
    if (!entry) return { state: 'clean' };
    if (entry.code === '??') return { state: 'untracked' };
    const d = await gitAsync(root, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty', '-U3', 'HEAD', '--', rel], { maxBytes: MAX_DIFF_BYTES, timeoutMs: 8000 });
    if (!d.ok) return { state: 'unavailable' };
    const lines = d.out.split('\n');
    const truncated = d.truncated || lines.length > MAX_DIFF_LINES;
    return { state: 'changed', text: redactSecrets(lines.slice(0, MAX_DIFF_LINES).join('\n')), truncated };
  }
}
