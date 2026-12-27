import { Worker } from 'node:worker_threads';
import type { HandoffRefs } from '../../shared/orchestration.js';
import type { ProjectGitState } from '../../shared/types.js';
import type { TreeState, CommitInfo, WorktreeListing, CheckoutState } from './git.js';
import { coded } from './http.js';

export type EvidenceJob = { kind: 'tree'; root?: string } | { kind: 'writer-root'; cwd: string } | { kind: 'recorded'; refs?: HandoffRefs; projectRoot?: string } |
  { kind: 'handoff'; cwd?: string; projectRoot?: string; managedScratch?: boolean; since?: string } | { kind: 'project'; root?: string; since: string; limit?: number } |
  // the checkout inventory (upgrade plan 1.6): a repository's worktrees as git lists them, and one checkout's state
  { kind: 'worktrees'; root: string } | { kind: 'checkout'; root: string; head?: string; branch?: string; defaultBranch?: string; main?: boolean };
export interface EvidenceOptions { signal?: AbortSignal; lane?: 'control' | 'background'; timeoutMs?: number }
type Pending = { id: number; job: EvidenceJob; lane: 'control' | 'background'; deadline: number; resolve(value: unknown): void; reject(error: Error): void };
type Slot = { worker: Worker; pending?: Pending };
const slots: Slot[] = [], queue: Pending[] = [];
let sequence = 0;
const observations = new Map<string, Promise<unknown>>();
function pump() {
  while (queue.length) {
    // Polls can occupy only one worker. Fresh launch/control evidence always has a lane.
    let next = queue.findIndex(p => p.lane === 'control');
    if (next < 0) { if (slots.some(s => s.pending?.lane === 'background')) break; next = 0; }
    let slot = slots.find(s => !s.pending);
    if (!slot && slots.length < 2) {
      const source = import.meta.url.endsWith('.ts'), entry = new URL(source ? './evidence-worker.ts' : './evidence-worker.js', import.meta.url).href;
      // From source (tests, npm run dev) Node 22.18+ strips the types itself. tsx here would start esbuild off the main thread,
      // and esbuild inherits the pipes of a main-thread Git call that is starting (measured, docs/tools/CAPABILITIES.md).
      const fromSource = "require('node:module').registerHooks({ resolve(s, c, next) { if (!/^\\.\\.?\\/.*\\.js$/.test(s)) return next(s, c); try { return next(s.slice(0, -3) + '.ts', c); } catch { return next(s, c); } } }); ";
      const bootstrap = `${source ? fromSource : ''}import(require('node:worker_threads').workerData.entry)`;
      const worker = new Worker(bootstrap, { eval: true, workerData: { entry }, execArgv: source ? ['--disable-warning=ExperimentalWarning'] : [] });
      slot = { worker }; slots.push(slot);
      const owned = slot;
      worker.on('message', (message: { id: number; result?: unknown; error?: string }) => {
        if (owned.pending?.id !== message.id) return;
        const pending = owned.pending; owned.pending = undefined; worker.unref();
        if (message.error) pending.reject(new Error(message.error)); else pending.resolve(message.result);
        pump();
      });
      const failed = (error: Error) => { owned.pending?.reject(error); owned.pending = undefined; const index = slots.indexOf(owned); if (index !== -1) slots.splice(index, 1); pump(); };
      worker.once('error', failed); worker.once('exit', code => { if (slots.includes(owned)) failed(new Error(`Evidence worker exited (${code}).`)); });
      worker.unref();
    }
    if (!slot) break;
    slot.pending = queue.splice(next, 1)[0]!; slot.worker.ref(); slot.worker.postMessage({ id: slot.pending.id, job: slot.pending.job, deadline: Math.min(slot.pending.deadline, Date.now() + 5000), lane: slot.pending.lane });
  }
}
/** FIFO within each lane, bounded waiting and work. Coalescing joins observations in progress only;
 * no cached result or background observation may authorize a later execution. Cancellation invalidates
 * the reply; the read-only worker finishes under its own deadline without retaining caller authority. */
export function evidenceJob<T>(job: EvidenceJob, options: EvidenceOptions = {}): Promise<T> {
  if (options.signal?.aborted) return Promise.reject(coded('Repository observation cancelled before completion.', 'CANCELLED'));
  const lane = options.lane ?? 'control', key = lane === 'background' && !options.signal ? JSON.stringify(job) : undefined;
  if (key && observations.has(key)) return observations.get(key)! as Promise<T>;
  if (queue.length >= (lane === 'background' ? 48 : 64)) return Promise.reject(coded('Repository evidence queue is full; retry when current observations finish.', 'EVIDENCE_UNAVAILABLE'));
  const work = new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error, value?: unknown) => { if (settled) return; settled = true; clearTimeout(timer); options.signal?.removeEventListener('abort', abort); if (error) reject(error); else resolve(value as T); };
    const pending: Pending = { id: ++sequence, job, lane, deadline: Date.now() + Math.max(25, Math.min(10_000, options.timeoutMs ?? 8000)), resolve: value => finish(undefined, value), reject: error => finish(coded(error.message, 'EVIDENCE_UNAVAILABLE')) };
    const cancel = (error: Error) => { const index = queue.indexOf(pending); if (index !== -1) queue.splice(index, 1); finish(error); pump(); };
    const abort = () => cancel(coded('Repository observation cancelled before completion.', 'CANCELLED'));
    const timer = setTimeout(() => cancel(coded('Repository observation deadline exceeded; retry this unchanged intent when the repository is available.', 'EVIDENCE_UNAVAILABLE')), Math.max(1, pending.deadline - Date.now()));
    options.signal?.addEventListener('abort', abort, { once: true });
    queue.push(pending); pump();
  });
  if (key) { observations.set(key, work); void work.finally(() => { if (observations.get(key) === work) observations.delete(key); }).catch(() => undefined); }
  return work;
}
export const treeEvidence = (root?: string, options?: EvidenceOptions) => evidenceJob<TreeState | undefined>({ kind: 'tree', root }, options);
/** The folder a writer's lock is keyed on (git.ts writerRoot: its repository, never a home folder or drive root kept in
 * git); never enumerates repository content. */
export const writerRootEvidence = (cwd: string, options?: EvidenceOptions) => evidenceJob<string | undefined>({ kind: 'writer-root', cwd }, options);
export const recordedEvidence = (refs?: HandoffRefs, projectRoot?: string, options?: EvidenceOptions) => evidenceJob<TreeState | undefined>({ kind: 'recorded', refs, projectRoot }, options);
export const handoffEvidence = (job: Omit<Extract<EvidenceJob, { kind: 'handoff' }>, 'kind'>, options?: EvidenceOptions) => evidenceJob<{ tree?: TreeState; outer?: string; root?: string; commits: CommitInfo[] }>({ kind: 'handoff', ...job }, options);
export const projectEvidence = (root: string | undefined, since: string, options?: EvidenceOptions, limit = 20) => evidenceJob<{ git?: ProjectGitState; commits: CommitInfo[] }>({ kind: 'project', root, since, limit }, options);
/** A repository's checkouts as git lists them (upgrade plan 1.6). Undefined when `root` is not a repository root. */
export const worktreesEvidence = (root: string, options?: EvidenceOptions) => evidenceJob<WorktreeListing | undefined>({ kind: 'worktrees', root }, options);
/** One checkout's state: changed and ignored files, how far its HEAD is from the default branch, the last write seen. */
export const checkoutEvidence = (job: Omit<Extract<EvidenceJob, { kind: 'checkout' }>, 'kind'>, options?: EvidenceOptions) => evidenceJob<CheckoutState | undefined>({ kind: 'checkout', ...job }, options);
