import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
import { GIT_READ_ARGS, GIT_READ_ENV, gitExecutable } from '../lib/git-safety.js';

/**
 * A project checkout's source identity, read by the service for the issue tools (G1, 2026-11-20; docs/issues/notes/G1.md,
 * A3's "a reporter cannot get the project checkout's fingerprint"). It is exactly what a check receipt and a build manifest
 * record: scripts/build-identity.mjs `sourceFingerprint` (commit, clean, the fingerprint over git's view of the files),
 * loaded from the app's own scripts folder as the snapshots reporter loads release-prune.mjs, so the tools and the checks
 * can never disagree about how a source is fingerprinted. The agent never supplies it: an attempt reported with
 * `source_from_checkout` takes this value, so an observed check on that same tree applies to the agent's attempt.
 *
 * Bounded. A full fingerprint hashes every file git sees, so it runs in a worker thread of its own with a time limit
 * (never on the thread that serves requests), one at a time per checkout, and is kept: the next ask first takes a cheap
 * key (HEAD, `git status`, and the size and time of each changed file; two Git calls with their own time limit) and
 * answers from the kept value when the key is the same. A folder that is no checkout of its own (no key) is kept a minute.
 */
export interface CheckoutSource { commit?: string; clean: boolean; fingerprint?: string; capture?: 'git' | 'tree'; files: number; at: string; reused: boolean; problem?: string }

const LIMIT_MS = 60_000, GIT_MS = 10_000, TREE_KEEP_MS = 60_000;
const BOOT = "const { parentPort, workerData } = require('node:worker_threads'); import(workerData.entry).then((m) => parentPort.postMessage({ source: m.trySourceFingerprint(workerData.repo) ?? null })).catch((e) => parentPort.postMessage({ error: String((e && e.message) || e) }));";
type Raw = { capture: 'git' | 'tree'; fingerprint: string; files: number; commit?: string; clean: boolean };

/** git by its resolved executable (never a bare name: lib/git-safety.ts), with the read-only arguments and environment. */
function git(repo: string, args: string[]): Promise<string | undefined> {
  const exe = gitExecutable();
  if (!exe) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    execFile(exe, [...GIT_READ_ARGS, '-C', repo, '-c', 'core.quotepath=off', ...args], { timeout: GIT_MS, windowsHide: true, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, ...GIT_READ_ENV } }, (error, stdout) => resolve(error ? undefined : String(stdout)));
  });
}

/** The cheap key: HEAD, what git status reports, and each changed file's size and time. Undefined for a folder that is no checkout. */
async function keyOf(repo: string): Promise<string | undefined> {
  const head = await git(repo, ['rev-parse', '--verify', '-q', 'HEAD']);
  if (head === undefined) return undefined;
  const status = await git(repo, ['status', '--porcelain=v1', '-uall', '--no-renames', '-z']);
  if (status === undefined) return undefined;
  const h = createHash('sha256').update(head).update('\0').update(status);
  for (const entry of status.split('\0').filter(Boolean).slice(0, 50_000)) {
    const rel = entry.slice(3);
    try { const st = fs.statSync(path.join(repo, rel)); h.update(`\0${rel}:${st.size}:${st.mtimeMs}`); } catch { h.update(`\0${rel}:gone`); }
  }
  return h.digest('hex');
}

export class CheckoutSources {
  private readonly kept = new Map<string, { key?: string; at: number; source: CheckoutSource }>();
  private readonly running = new Map<string, Promise<CheckoutSource>>();

  /** module: scripts/build-identity.mjs of the app's own folder. */
  constructor(private readonly opts: { module: string; limitMs?: number }) {}

  /** The checkout's source now: the kept value while its key holds, else a fresh fingerprint (time-limited). */
  async of(repo: string): Promise<CheckoutSource> {
    const root = path.resolve(repo);
    const running = this.running.get(root);
    if (running) return running;
    const job = this.read(root).finally(() => this.running.delete(root));
    this.running.set(root, job);
    return job;
  }

  private async read(root: string): Promise<CheckoutSource> {
    const now = new Date().toISOString();
    if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) return { clean: false, files: 0, at: now, reused: false, problem: 'The project\'s folder is not there.' };
    const key = await keyOf(root), kept = this.kept.get(root);
    if (kept && !kept.source.problem && (key ? kept.key === key : !kept.key && Date.now() - kept.at < TREE_KEEP_MS)) return { ...kept.source, reused: true };
    const source = await this.fingerprint(root);
    // a key taken again after the fingerprint must still be the same: a checkout that changed meanwhile keeps no value
    const after = key ? await keyOf(root) : undefined;
    if (!source.problem && (!key || after === key)) { this.kept.set(root, { ...(key ? { key } : {}), at: Date.now(), source }); if (this.kept.size > 50) this.kept.delete(this.kept.keys().next().value!); }
    else if (!source.problem) return { clean: false, files: 0, at: source.at, reused: false, problem: 'The checkout changed while its source was read, so no one tree was read. Ask again.' };
    return source;
  }

  private fingerprint(root: string): Promise<CheckoutSource> {
    const at = new Date().toISOString(), failed = (problem: string): CheckoutSource => ({ clean: false, files: 0, at, reused: false, problem });
    if (!fs.existsSync(this.opts.module)) return Promise.resolve(failed('This copy of Lattice Aspect has no scripts/build-identity.mjs, so a checkout\'s source cannot be read here.'));
    return new Promise((resolve) => {
      let worker: Worker;
      try { worker = new Worker(BOOT, { eval: true, workerData: { entry: pathToFileURL(this.opts.module).href, repo: root } }); }
      catch (error) { resolve(failed(`The source could not be read: ${(error as Error).message}.`)); return; }
      let settled = false;
      const finish = (s: CheckoutSource) => { if (settled) return; settled = true; clearTimeout(timer); void worker.terminate(); resolve(s); };
      const timer = setTimeout(() => finish(failed('Reading the checkout\'s source took too long and was stopped.')), this.opts.limitMs ?? LIMIT_MS);
      timer.unref?.();
      worker.unref();
      worker.once('message', (m: { source?: Raw | null; error?: string }) => {
        const s = m.source;
        if (!s) { finish(failed(`The source could not be read${m.error ? `: ${m.error.slice(0, 200)}` : ''}.`)); return; }
        finish({ ...(s.commit ? { commit: s.commit } : {}), clean: !!s.clean, fingerprint: s.fingerprint, capture: s.capture, files: s.files, at, reused: false });
      });
      worker.once('error', (error) => finish(failed(`The source could not be read: ${error.message}.`)));
      worker.once('exit', () => finish(failed('The source could not be read: the reading thread ended without an answer.')));
    });
  }
}
