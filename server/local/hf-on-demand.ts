import { coded } from '../lib/http.js';
import type { HardwareProfile } from '../../shared/local-hardware.js';
import {
  buildUnavailableAssessment,
  buildUserModelAssessment,
  type UserModelAssessment,
  type UserVerdict,
} from '../../shared/local-assessment.js';
import {
  parseHfTarget,
  type AnalyzeRepoOptions,
} from '../../shared/local-hf-analyzer.js';
import type { HfRevisionCache, HfCacheStats } from './hf-cache.js';
import {
  HfRateCoordinator,
  hfInspectRepo,
  type HfInspectOptions,
  type HfInspectResult,
  type HfRateCoordinatorStats,
} from './hf-inspect.js';
import type { LocalIntelligenceStore } from './intelligence.js';

/**
 * Dependable On-Demand Hugging Face Model Assessment Service (M5/M8/L1/L8 hardened, 2026-11-23).
 *
 * Production invariants:
 *  - One overall deadline per assess() (default 15 s, max 30 s) and per compare() (default 20 s, max 30 s) enforced
 *    with a real AbortSignal threaded through every fetch, retry, rate-limit wait, and semaphore wait (M5).
 *  - Global concurrency cap (default 3 active inspections) across all callers and compare() calls (M5).
 *  - Coalesces concurrent requests for the same repo@revision, including refresh requests (M5).
 *  - Never silently drops an invalid revision to main or mislabels an offline cached commit with another requested revision (M8).
 *  - Keeps buildUserModelAssessment() outside network catch blocks so code errors never masquerade as HF outages (L1).
 */

export const ON_DEMAND_DEFAULTS = Object.freeze({
  assessDeadlineMs: 15_000,
  compareDeadlineMs: 20_000,
  maxDeadlineMs: 30_000,
  maxConcurrentInspections: 3,
});

export interface OnDemandServiceOptions {
  cache: HfRevisionCache;
  intelligence: LocalIntelligenceStore;
  rateCoordinator?: HfRateCoordinator;
  /** Global concurrency cap across all live HF inspections (default 3, clamped 1..6; M5). */
  maxConcurrentInspections?: number;
  /** Default overall deadline per assess() in ms (default 15,000, max 30,000; M5). */
  defaultDeadlineMs?: number;
  /** Optional default fetch / hubBase overrides for deterministic unit tests and stand-in servers. */
  inspectDefaults?: Pick<HfInspectOptions, 'fetch' | 'hubBase' | 'timeoutMs' | 'now' | 'sleep' | 'maxRetries' | 'maxRetryWaitMs'>;
}

export interface OnDemandAssessOptions extends AnalyzeRepoOptions {
  /** Never make outbound network requests; return cached snapshot (if present) or structured offline response. */
  offlineOnly?: boolean;
  /** When live inspection fails due to network/outage/timeout/5xx/429, fall back to cached snapshot (default true). */
  allowOfflineFallback?: boolean;
  /** Force bypassing cached sha check for this request (still coalesced across concurrent refresh callers, M5). */
  refresh?: boolean;
  /** Skip 1 MiB GGUF Range header read. */
  skipGgufHeader?: boolean;
  /** Overall deadline in ms for this assessment (clamped 50..30,000; M5). */
  deadlineMs?: number;
  /** Caller AbortSignal for real cancellation (M5). */
  signal?: AbortSignal;
}

const VERDICT_ORDER: Readonly<Record<UserVerdict, number>> = Object.freeze({
  'verified-working': 0,
  'measured-same-card': 1,
  'likely-compatible': 2,
  'compatible-with-changes': 3,
  'unknown-missing-evidence': 4,
  'insufficient-resources': 5,
  'unsupported-runtime': 6,
});

function extractQuantHintFromUrl(rawTarget: string): string | undefined {
  const m = /\/(?:blob|resolve)\/[^/]+\/[^?#]*?([A-Za-z0-9_-]*(?:IQ|Q|UD-Q|BF16|F16|FP16|FP8|MXFP4)[A-Za-z0-9_]*)(?:-\d+-of-\d+)?\.gguf/i.exec(rawTarget);
  if (!m?.[1]) return undefined;
  const tail = /(UD-I?Q\d_[A-Z0-9_]+|I?Q\d_[A-Z0-9_]+|BF16|F16|FP16|FP8|MXFP4)$/i.exec(m[1]);
  return tail?.[1];
}

function classifyFetchError(error: unknown): {
  kind: 'not-found' | 'gated' | 'rate-limited' | 'bad-request' | 'too-large' | 'timeout' | 'network-or-outage';
  message: string;
} {
  const msg = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: string } | null)?.code;
  if (code === 'TIMEOUT') return { kind: 'timeout', message: msg };
  if (code === 'TOO_LARGE') return { kind: 'too-large', message: msg };
  if (code === 'BAD_REQUEST') return { kind: 'bad-request', message: msg };
  if (code === 'NOT_FOUND' || /\b404\b|not found/i.test(msg)) return { kind: 'not-found', message: msg };
  if (code === 'PROVIDER_REFUSED' || code === 'UNAUTHORIZED' || code === 'FORBIDDEN' || /\b401\b|\b403\b|gated|forbidden|unauthorized/i.test(msg)) return { kind: 'gated', message: msg };
  if (code === 'RATE_LIMITED' || /\b429\b|rate limit/i.test(msg)) return { kind: 'rate-limited', message: msg };
  return { kind: 'network-or-outage', message: msg };
}

/** Abort-aware counting semaphore capping concurrent live HF inspections globally (M5). */
class InspectionSemaphore {
  private active = 0;
  private readonly waiters: Array<{ resolve: () => void; reject: (err: Error) => void; signal?: AbortSignal; onAbort?: () => void; limited: boolean }> = [];

  constructor(private readonly maxConcurrent: number) {}

  activeCount(): number { return this.active; }

  /** limited (2026-11-24): an open that is not the owner's page's (an agent's, the voice's) may use every slot but one, so
   * one is always left for the owner's page; the owner's opens and every other caller use them all. */
  private capOf(limited: boolean): number { return limited ? Math.max(1, this.maxConcurrent - 1) : this.maxConcurrent; }

  async acquire(signal?: AbortSignal, limited = false): Promise<void> {
    if (signal?.aborted) throw coded('Inspection timed out or was cancelled.', 'TIMEOUT');
    if (this.active < this.capOf(limited)) {
      this.active += 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const waiter: { resolve: () => void; reject: (err: Error) => void; signal?: AbortSignal; onAbort?: () => void; limited: boolean } = { resolve, reject, signal, limited };
      if (signal) {
        waiter.onAbort = () => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(coded('Inspection timed out or was cancelled while waiting for a concurrency slot.', 'TIMEOUT'));
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  release(): void {
    // the slot passes to the first waiter that may take it: with this one gone, a limited waiter needs a slot under its cap
    const idx = this.waiters.findIndex((w) => !w.limited || this.active - 1 < this.capOf(true));
    const next = idx >= 0 ? this.waiters.splice(idx, 1)[0] : undefined;
    if (next) {
      if (next.signal && next.onAbort) next.signal.removeEventListener('abort', next.onAbort);
      next.resolve();
      return;
    }
    this.active = Math.max(0, this.active - 1);
  }
}

interface InflightEntry {
  promise: Promise<HfInspectResult>;
  controller: AbortController;
  waiters: number;
}

export class OnDemandAssessmentService {
  private readonly cache: HfRevisionCache;
  private readonly intelligence: LocalIntelligenceStore;
  private readonly rateCoordinator: HfRateCoordinator;
  private readonly semaphore: InspectionSemaphore;
  private readonly defaultDeadlineMs: number;
  private readonly inspectDefaults: Pick<HfInspectOptions, 'fetch' | 'hubBase' | 'timeoutMs' | 'now' | 'sleep' | 'maxRetries' | 'maxRetryWaitMs'>;
  private readonly inflight = new Map<string, InflightEntry>();

  constructor(opts: OnDemandServiceOptions) {
    this.cache = opts.cache;
    this.intelligence = opts.intelligence;
    this.rateCoordinator = opts.rateCoordinator ?? new HfRateCoordinator();
    const maxConc = Math.max(1, Math.min(6, Math.floor(opts.maxConcurrentInspections ?? ON_DEMAND_DEFAULTS.maxConcurrentInspections)));
    this.semaphore = new InspectionSemaphore(maxConc);
    this.defaultDeadlineMs = Math.max(50, Math.min(ON_DEMAND_DEFAULTS.maxDeadlineMs, Math.floor(opts.defaultDeadlineMs ?? ON_DEMAND_DEFAULTS.assessDeadlineMs)));
    this.inspectDefaults = opts.inspectDefaults ?? {};
  }

  cacheStats(): HfCacheStats {
    return this.cache.stats();
  }

  rateStats(): HfRateCoordinatorStats {
    return this.rateCoordinator.stats();
  }

  activeInspections(): number {
    return this.semaphore.activeCount();
  }

  /**
   * One open's reads (2026-11-24, "Can it run here?", docs/LOCAL-MODELS.md §29) under this service's rules: a slot of the
   * three that run at once, waited for within the deadline, and one deadline (15 s by default) over the wait and every read
   * fn makes with the signal it is handed. Past the deadline it ends at once, whatever fn is doing, saying so.
   *
   * Gentler (2026-11-24): fn is also handed `soft`, a signal that ends a quarter of the deadline (at most 4 s) before it, for
   * the reads that may be cut short and noted (the first megabyte) so the file list still answers. owner: the owner's page's
   * open, which may take the slot always left for it; any other open (an agent's, the voice's) uses every slot but that one.
   */
  async run<T>(fn: (signal: AbortSignal, soft: AbortSignal) => Promise<T>, opts: { deadlineMs?: number; signal?: AbortSignal; owner?: boolean } = {}): Promise<T> {
    const ms = Math.max(50, Math.min(ON_DEMAND_DEFAULTS.maxDeadlineMs, Math.floor(opts.deadlineMs ?? this.defaultDeadlineMs)));
    const { controller, cleanup } = this.createDeadlineController(ms, opts.signal);
    const softController = new AbortController();
    const softTimer = setTimeout(() => softController.abort(), ms - Math.min(4_000, Math.floor(ms / 4)));
    const endSoft = () => softController.abort();
    controller.signal.addEventListener('abort', endSoft, { once: true });
    // UNAVAILABLE (a 503, as every Hugging Face read that did not answer), never a server error
    const late = () => coded(`Hugging Face did not answer within ${Math.round(ms / 1000)} seconds. Nothing was kept from this try.`, 'UNAVAILABLE');
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_r, reject) => { onAbort = () => reject(late()); controller.signal.addEventListener('abort', onAbort, { once: true }); });
    aborted.catch(() => undefined);
    let held = false;
    const acquiring = this.semaphore.acquire(controller.signal, opts.owner !== true).then(() => { held = true; });
    acquiring.catch(() => undefined);
    try {
      await Promise.race([acquiring, aborted]);
      return await Promise.race([fn(controller.signal, softController.signal), aborted]);
    } catch (error) {
      if (controller.signal.aborted) throw late();
      throw error;
    } finally {
      // a slot taken after the deadline ended the wait is given back the moment it arrives
      if (held) this.semaphore.release();
      else acquiring.then(() => this.semaphore.release(), () => undefined);
      if (onAbort) controller.signal.removeEventListener('abort', onAbort);
      controller.signal.removeEventListener('abort', endSoft);
      clearTimeout(softTimer);
      cleanup();
    }
  }

  private createDeadlineController(deadlineMs: number, callerSignal?: AbortSignal): { controller: AbortController; cleanup: () => void } {
    const controller = new AbortController();
    const clamped = Math.max(50, Math.min(ON_DEMAND_DEFAULTS.maxDeadlineMs, Math.floor(deadlineMs)));
    const onCallerAbort = () => controller.abort(callerSignal?.reason ?? coded('Inspection cancelled by caller.', 'TIMEOUT'));
    if (callerSignal?.aborted) {
      onCallerAbort();
      return { controller, cleanup: () => undefined };
    }
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
    const timer = setTimeout(() => {
      controller.abort(coded(`Inspection exceeded the ${Math.round(clamped / 1000)}s overall deadline.`, 'TIMEOUT'));
    }, clamped);
    return {
      controller,
      cleanup: () => {
        clearTimeout(timer);
        callerSignal?.removeEventListener('abort', onCallerAbort);
      },
    };
  }

  private async fetchInspectionCoalesced(
    repo: string,
    target: string,
    revision: string | undefined,
    opts: OnDemandAssessOptions,
    signal: AbortSignal,
  ): Promise<HfInspectResult> {
    // M5 + N3: Coalesce even refresh requests, but NEVER join an entry whose shared controller is already aborted/stalled
    const key = `${repo.toLowerCase()}@${(revision ?? 'main').toLowerCase()}${opts.skipGgufHeader ? ':nohdr' : ''}${opts.refresh ? ':refresh' : ''}`;
    let entry = this.inflight.get(key);
    if (!entry || entry.controller.signal.aborted) {
      const sharedController = new AbortController();
      const promise = (async () => {
        await this.semaphore.acquire(sharedController.signal);
        try {
          const inspectOpts: HfInspectOptions = {
            ...this.inspectDefaults,
            cache: opts.refresh ? undefined : this.cache,
            rateCoordinator: this.rateCoordinator,
            skipGgufHeader: opts.skipGgufHeader,
            signal: sharedController.signal,
          };
          const res = await hfInspectRepo(target, inspectOpts);
          if (opts.refresh && res.inspection.sha) {
            this.cache.put({
              repo: res.inspection.repo,
              sha: res.inspection.sha,
              inspection: res.inspection,
              metadataSources: res.metadataSources,
              fetchNotes: res.fetchNotes,
              skippedGgufHeader: !!opts.skipGgufHeader,
            });
          }
          return res;
        } finally {
          this.semaphore.release();
        }
      })().finally(() => {
        if (this.inflight.get(key)?.promise === promise) this.inflight.delete(key);
      });
      entry = { promise, controller: sharedController, waiters: 0 };
      this.inflight.set(key, entry);
    }

    entry.waiters += 1;
    let releasedWaiter = false;
    const releaseWaiter = () => {
      if (releasedWaiter) return;
      releasedWaiter = true;
      entry!.waiters = Math.max(0, entry!.waiters - 1);
      // Cancel underlying network inspection only when ALL coalesced callers have aborted/timed out
      if (entry!.waiters === 0 && !entry!.controller.signal.aborted) {
        entry!.controller.abort(coded('All waiting callers cancelled or timed out.', 'TIMEOUT'));
      }
    };

    if (signal.aborted) {
      releaseWaiter();
      throw coded('Inspection timed out or was cancelled.', 'TIMEOUT');
    }

    return new Promise<HfInspectResult>((resolve, reject) => {
      const onAbort = () => {
        releaseWaiter();
        reject(coded('Inspection timed out or was cancelled.', 'TIMEOUT'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      entry!.promise.then(
        (res) => {
          signal.removeEventListener('abort', onAbort);
          releasedWaiter = true;
          resolve(res);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          releasedWaiter = true;
          reject(err);
        },
      );
    });
  }

  /**
   * Inspect any Hugging Face model URL or owner/repo on demand and return the 3-question user assessment.
   * Enforces an overall deadline (M5), strict revision checks (M8), and isolates network failures from analyzer bugs (L1).
   */
  async assess(
    target: string,
    hardware: HardwareProfile | null,
    opts: OnDemandAssessOptions = {},
  ): Promise<UserModelAssessment> {
    const parsed = parseHfTarget(target);
    if (!parsed.ok) {
      const isNonModelSpaceOrDataset = /datasets and spaces/i.test(parsed.reason);
      return buildUnavailableAssessment({
        repo: target.trim() || '(empty)',
        failureCategory: isNonModelSpaceOrDataset ? 'non-standalone' : 'unavailable-or-offline',
        headline: isNonModelSpaceOrDataset ? 'Not a runnable model repository' : 'Invalid Hugging Face repository, URL, or revision',
        explanation: parsed.reason,
        missingEvidence: [parsed.reason],
      });
    }

    const { repo, revision } = parsed;
    const urlQuantHint = opts.requestedQuantization ?? extractQuantHintFromUrl(target);
    const analyzeOpts: AnalyzeRepoOptions = {
      ...opts,
      ...(urlQuantHint ? { requestedQuantization: urlQuantHint } : {}),
    };
    const benchmarks = this.intelligence.benchmarksForRepo(repo);

    // 1. Offline-only mode: zero outbound network traffic, O(1) lookup via .ref.json (M8: never mislabel revision)
    if (opts.offlineOnly) {
      const cached = revision && /^[0-9a-f]{40}$/i.test(revision)
        ? this.cache.get(repo, revision)
        : this.cache.getLatest(repo);
      if (cached) {
        if (revision && revision.toLowerCase() !== 'main' && cached.sha.toLowerCase() !== revision.toLowerCase()) {
          return buildUnavailableAssessment({
            repo,
            revision,
            failureCategory: 'unavailable-or-offline',
            headline: `Offline — requested revision "${revision}" is not cached`,
            explanation: `Lattice Aspect is running offline. Only commit ${cached.sha.slice(0, 8)} of "${repo}" is cached locally, which does not match requested revision "${revision}".`,
            offlineNotice: `Offline mode: cached commit ${cached.sha.slice(0, 8)} differs from requested revision "${revision}".`,
          });
        }
        return buildUserModelAssessment(cached.inspection, hardware, benchmarks, {
          cacheStatus: 'cached-offline-stale',
          cachedAt: cached.cachedAt,
          revision: cached.sha,
          offlineNotice: `Offline mode: using cached metadata from ${cached.cachedAt} (commit ${cached.sha.slice(0, 8)}); repository updates on Hugging Face were not checked.`,
          metadataSources: cached.metadataSources,
          requestedOptions: analyzeOpts,
        });
      }
      return buildUnavailableAssessment({
        repo,
        revision,
        failureCategory: 'unavailable-or-offline',
        headline: 'Offline — no cached metadata for this repository',
        explanation: `Lattice Aspect is running offline and "${repo}" has not been inspected on this PC before. Reconnect to inspect its Hugging Face metadata.`,
        offlineNotice: 'Offline mode enabled; no cached snapshot available.',
      });
    }

    // 2. Live inspection under one overall deadline + global concurrency cap (M5)
    const { controller, cleanup } = this.createDeadlineController(opts.deadlineMs ?? this.defaultDeadlineMs, opts.signal);
    let inspected: HfInspectResult | null = null;
    let fetchError: unknown = null;
    try {
      inspected = await this.fetchInspectionCoalesced(repo, target, revision, opts, controller.signal);
    } catch (error) {
      fetchError = error;
    } finally {
      cleanup();
    }

    // L1: Run buildUserModelAssessment() OUTSIDE the network try/catch so analyzer bugs never masquerade as HF outages
    if (inspected) {
      return buildUserModelAssessment(inspected.inspection, hardware, benchmarks, {
        cacheStatus: inspected.fromCache ? 'cached-fresh' : 'live',
        revision: inspected.inspection.sha ?? revision,
        metadataSources: inspected.metadataSources,
        requestedOptions: analyzeOpts,
      });
    }

    const err = classifyFetchError(fetchError);
    if (err.kind === 'bad-request') {
      return buildUnavailableAssessment({
        repo,
        revision,
        failureCategory: 'unavailable-or-offline',
        headline: 'Invalid repository or revision request',
        explanation: err.message,
        missingEvidence: [err.message],
      });
    }
    if (err.kind === 'too-large') {
      return buildUnavailableAssessment({
        repo,
        revision,
        failureCategory: 'unavailable-or-offline',
        headline: 'Repository metadata exceeded safety size limit',
        explanation: `"${repo}" returned a file list larger than Lattice Aspect's 8 MiB safety cap (${err.message}).`,
        missingEvidence: [err.message],
      });
    }
    if (err.kind === 'not-found') {
      return buildUnavailableAssessment({
        repo,
        revision,
        failureCategory: 'unavailable-or-offline',
        headline: 'Repository not found on Hugging Face',
        explanation: `"${repo}" returned HTTP 404. It may have been deleted, renamed, mistyped, or marked private.`,
        missingEvidence: ['Repository listing returned HTTP 404 (not found or private).'],
      });
    }
    if (err.kind === 'gated') {
      const is401 = /\b401\b|unauthorized/i.test(err.message);
      return buildUnavailableAssessment({
        repo,
        revision,
        failureCategory: is401 ? 'unavailable-or-offline' : 'gated-access',
        headline: is401 ? 'Repository not found, private, or requires authentication' : 'Gated or private repository — access required',
        explanation: is401
          ? `Hugging Face returned HTTP 401 for "${repo}". It may not exist, or it may be private or require authentication.`
          : `Hugging Face refused unauthenticated metadata access for "${repo}". Accept the repository license on Hugging Face or check access permissions.`,
        missingEvidence: [is401 ? 'Repository returned HTTP 401 (not found, private, or requires authentication).' : 'Metadata access blocked by Hugging Face gating (HTTP 403).'],
        dependencies: [{ kind: 'hf-access', name: 'Hugging Face access', required: true, detail: 'Repository requires Hugging Face license approval or authentication if private/gated.' }],
      });
    }

    // Transient outage / timeout / network offline / 429: fall back to cached snapshot when compatible with requested revision (M8)
    if (opts.allowOfflineFallback !== false) {
      const cached = revision && /^[0-9a-f]{40}$/i.test(revision)
        ? this.cache.get(repo, revision)
        : this.cache.getLatest(repo);
      if (cached && (!revision || revision.toLowerCase() === 'main' || cached.sha.toLowerCase() === revision.toLowerCase())) {
        return buildUserModelAssessment(cached.inspection, hardware, benchmarks, {
          cacheStatus: 'cached-offline-stale',
          cachedAt: cached.cachedAt,
          revision: cached.sha,
          offlineNotice: `Hugging Face could not be reached (${err.message}); showing cached assessment from ${cached.cachedAt} (commit ${cached.sha.slice(0, 8)}).`,
          metadataSources: cached.metadataSources,
          requestedOptions: analyzeOpts,
        });
      }
    }

    return buildUnavailableAssessment({
      repo,
      revision,
      failureCategory: 'unavailable-or-offline',
      headline: err.kind === 'timeout'
        ? 'Hugging Face inspection timed out'
        : err.kind === 'rate-limited'
          ? 'Hugging Face rate limit reached'
          : 'Hugging Face temporarily unavailable',
      explanation: `Could not inspect "${repo}" right now (${err.message}), and no matching cached snapshot is stored locally.`,
      offlineNotice: err.message,
    });
  }

  /**
   * Assess and rank up to 6 arbitrary Hugging Face repositories side-by-side under ONE shared overall deadline
   * and the global concurrency cap (M5).
   */
  async compare(
    targets: readonly string[],
    hardware: HardwareProfile | null,
    opts: OnDemandAssessOptions = {},
  ): Promise<UserModelAssessment[]> {
    const bounded = [...new Set(targets.map((t) => t.trim()).filter(Boolean))].slice(0, 6);
    const { controller, cleanup } = this.createDeadlineController(opts.deadlineMs ?? ON_DEMAND_DEFAULTS.compareDeadlineMs, opts.signal);
    try {
      const results = await Promise.all(bounded.map((t) => this.assess(t, hardware, {
        ...opts,
        signal: controller.signal,
        deadlineMs: opts.deadlineMs ?? ON_DEMAND_DEFAULTS.compareDeadlineMs,
      })));
      return results.sort((a, b) => {
        const va = VERDICT_ORDER[a.canRun.verdict] ?? 9;
        const vb = VERDICT_ORDER[b.canRun.verdict] ?? 9;
        if (va !== vb) return va - vb;
        const da = a.howWell.exactMeasured?.decodeTokPerSec ?? -1;
        const db = b.howWell.exactMeasured?.decodeTokPerSec ?? -1;
        if (da !== db) return db - da;
        return a.provenance.repo.localeCompare(b.provenance.repo, 'en');
      });
    } finally {
      cleanup();
    }
  }
}
