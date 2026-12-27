import { coded } from '../lib/http.js';
import { fetchHubFile, hubFiles, hubHeader, type HubOptions, type HubResponseMeta } from './hub.js';
import type { HfRevisionCache } from './hf-cache.js';
import { hubChoices, isCommit, revisionProblem, type HubListing } from '../../shared/local-hub.js';
import { headerFileOf, type HubHeader } from '../../shared/local-hub-search.js';
import {
  parseHfTarget,
  type HfAdapterConfig,
  type HfModelIndex,
  type HfRepoInspection,
  type HfSiblingMeta,
  type HfTransformersConfig,
} from '../../shared/local-hf-analyzer.js';

/**
 * On-demand Hugging Face metadata inspector (N1/N2/M4/M5/M6/M8 hardened, 2026-11-24).
 *
 * Strictly zero-weight-download and delegates EVERY Hugging Face HTTP read directly to server/local/hub.ts:
 *  - hubFiles(..., { includeExtra: true, signal, onMeta, retry }) for the single 8 MiB capped /api/models listing
 *    (no res.clone() or second body read — N2).
 *  - fetchHubFile(..., { maxBytes, signal, onMeta }) for tiny pinned JSON configs (config.json/params.json,
 *    adapter_config.json, model_index.json, model.safetensors.index.json; capped at 2 MiB, at most 2 redirects).
 *  - hubHeader(..., { signal, onMeta }) for the 1 MiB GGUF Range header read.
 *  - opts.signal stays connected through every request's headers AND response body read until completion or abort (N1).
 *  - Zero credentials, cookies, or Authorization headers; public repositories only.
 *  - Refuses invalid revisions strictly via shared/local-hub.ts's revisionProblem() — never silently falling back to main (M8).
 */

const CONFIG_MAX_BYTES = 2 * 1024 * 1024;
const INDEX_MAX_BYTES = 2 * 1024 * 1024;
const HEX40 = /^[0-9a-f]{40}$/i;

export type HfRateBucket = 'api' | 'resolvers';

export interface HfRateLimitInfo {
  bucket?: HfRateBucket | null;
  remaining: number | null;
  limit: number | null;
  resetSeconds: number | null;
  retryAfterSeconds: number | null;
  raw?: string;
}

export interface HfRateCoordinatorStats {
  apiRequests: number;
  resolverRequests: number;
  minApiRemaining: number | null;
  minResolverRemaining: number | null;
  rateLimit429Count: number;
  rateLimitPauses: number;
  retryRecoveries: number;
}

export interface HfRateCoordinatorOptions {
  apiMinHeadroom?: number;
  resolverMinHeadroom?: number;
  maxPauseMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  onPause?: (msg: string) => void;
}

interface BucketState {
  remaining: number | null;
  limit: number | null;
  resetAtMs: number;
  pauseUntilMs: number;
  nextSlotMs: number;
}

/** Abort-aware sleep so overall assessment deadlines cancel rate pauses immediately (M5). */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(coded('Inspection timed out or was cancelled.', 'TIMEOUT'));
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(coded('Inspection timed out or was cancelled.', 'TIMEOUT'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Shared request coordinator across on-demand Hugging Face inspections.
 * Tracks `api` (500/300s) and `resolvers` (3,000/300s) buckets from live IETF Ratelimit headers,
 * paces smoothly as headroom shrinks, and honors AbortSignal deadlines immediately (M5).
 */
export class HfRateCoordinator {
  private readonly apiMinHeadroom: number;
  private readonly resolverMinHeadroom: number;
  private readonly maxPauseMs: number;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly nowFn: () => number;
  private readonly onPause?: (msg: string) => void;
  private readonly buckets: Record<HfRateBucket, BucketState> = {
    api: { remaining: null, limit: null, resetAtMs: 0, pauseUntilMs: 0, nextSlotMs: 0 },
    resolvers: { remaining: null, limit: null, resetAtMs: 0, pauseUntilMs: 0, nextSlotMs: 0 },
  };
  private apiRequests = 0;
  private resolverRequests = 0;
  private minApiRemaining: number | null = null;
  private minResolverRemaining: number | null = null;
  private rateLimit429Count = 0;
  private rateLimitPauses = 0;
  private retryRecoveries = 0;

  constructor(opts: HfRateCoordinatorOptions = {}) {
    this.apiMinHeadroom = opts.apiMinHeadroom ?? 18;
    this.resolverMinHeadroom = opts.resolverMinHeadroom ?? 40;
    this.maxPauseMs = opts.maxPauseMs ?? 30_000;
    this.sleepFn = opts.sleep ?? abortableSleep;
    this.nowFn = opts.now ?? (() => Date.now());
    this.onPause = opts.onPause;
  }

  async beforeRequest(bucket: HfRateBucket, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw coded('Inspection timed out or was cancelled.', 'TIMEOUT');
    const state = this.buckets[bucket];
    const now = this.nowFn();
    const headroom = bucket === 'api' ? this.apiMinHeadroom : this.resolverMinHeadroom;
    if (state.pauseUntilMs > now) {
      const waitMs = Math.min(this.maxPauseMs, state.pauseUntilMs - now);
      if (waitMs > 50) await this.sleepFn(waitMs, signal);
    } else if (state.remaining !== null && state.remaining <= headroom && state.resetAtMs > now) {
      const waitMs = Math.min(this.maxPauseMs, Math.max(1_000, state.resetAtMs - now + 1_500));
      state.pauseUntilMs = now + waitMs;
      this.rateLimitPauses += 1;
      this.onPause?.(`[rate-limit:${bucket}] remaining=${state.remaining} <= ${headroom}, pausing ${(waitMs / 1000).toFixed(0)}s...`);
      await this.sleepFn(waitMs, signal);
    } else if (state.remaining !== null && state.resetAtMs > now) {
      const lowBand = bucket === 'api' ? 80 : 250;
      if (state.remaining < lowBand) {
        const budget = Math.max(1, state.remaining - headroom);
        const spanMs = Math.max(500, state.resetAtMs - now);
        const idealSpacingMs = Math.min(2_500, Math.max(40, Math.ceil(spanMs / budget)));
        const slot = Math.max(now, state.nextSlotMs);
        state.nextSlotMs = slot + idealSpacingMs;
        if (slot > now) await this.sleepFn(slot - now, signal);
      }
    }
    if (signal?.aborted) throw coded('Inspection timed out or was cancelled.', 'TIMEOUT');
    if (bucket === 'api') this.apiRequests += 1;
    else this.resolverRequests += 1;
  }

  observe(bucket: HfRateBucket, rl: HfRateLimitInfo | null, status: number): void {
    const effectiveBucket = rl?.bucket ?? bucket;
    const state = this.buckets[effectiveBucket];
    const now = this.nowFn();
    if (rl) {
      if (rl.remaining !== null) {
        state.remaining = rl.remaining;
        if (effectiveBucket === 'api') {
          this.minApiRemaining = this.minApiRemaining === null ? rl.remaining : Math.min(this.minApiRemaining, rl.remaining);
        } else {
          this.minResolverRemaining = this.minResolverRemaining === null ? rl.remaining : Math.min(this.minResolverRemaining, rl.remaining);
        }
      }
      if (rl.limit !== null) state.limit = rl.limit;
      if (rl.resetSeconds !== null) state.resetAtMs = now + rl.resetSeconds * 1000;
    }
    if (status === 429) {
      this.rateLimit429Count += 1;
      const waitSec = rl?.retryAfterSeconds ?? rl?.resetSeconds ?? 15;
      const waitMs = Math.min(this.maxPauseMs, Math.max(1_000, (waitSec + 1) * 1000));
      state.pauseUntilMs = Math.max(state.pauseUntilMs, now + waitMs);
      this.rateLimitPauses += 1;
      this.onPause?.(`[rate-limit-429:${effectiveBucket}] HTTP 429, pausing ${(waitMs / 1000).toFixed(0)}s...`);
    }
  }

  recordRetryRecovery(): void { this.retryRecoveries += 1; }

  stats(): HfRateCoordinatorStats {
    return {
      apiRequests: this.apiRequests,
      resolverRequests: this.resolverRequests,
      minApiRemaining: this.minApiRemaining,
      minResolverRemaining: this.minResolverRemaining,
      rateLimit429Count: this.rateLimit429Count,
      rateLimitPauses: this.rateLimitPauses,
      retryRecoveries: this.retryRecoveries,
    };
  }
}

export interface HfInspectOptions extends HubOptions {
  cache?: HfRevisionCache;
  /** Optional explicit revision override (strictly checked by revisionProblem, never defaulted to main on error, M8). */
  revision?: string;
  /** Overall AbortSignal for real cancellation across all fetches, retries, and rate waits (M5). */
  signal?: AbortSignal;
  /** Skip the 1 MiB GGUF Range header read (faster; marks cache entry skippedGgufHeader=true, L3). */
  skipGgufHeader?: boolean;
  /** Max retries on HTTP 429 or transient 5xx (default 1). */
  maxRetries?: number;
  /** Maximum backoff wait in ms before refusing a 429 (default 5000). */
  maxRetryWaitMs?: number;
  /** Optional shared dual-bucket rate coordinator across concurrent workers. */
  rateCoordinator?: HfRateCoordinator;
  /** Test seam for rate-limit sleep. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  /** "Can it run here?" (2026-11-24, docs/LOCAL-MODELS.md §29): the file list (read with includeExtra) and the first megabyte
   * the page's open already read. Given, the inspection asks for neither again: one file-list read per open, one header read.
   * Only the tiny pinned JSON files a GGUF repository rarely has (config.json and the like) can still be asked. */
  prefetched?: { listing: HubListing; header: HubHeader | null };
  /** Ask Hugging Face for nothing more (2026-11-24): the open's header read was cut short to keep inside its deadline, so the
   * tiny JSON files are not asked either, and the inspection is made from what was already read. */
  noFurtherReads?: boolean;
}

export interface HfInspectResult {
  inspection: HfRepoInspection;
  fromCache: boolean;
  metadataSources: string[];
  fetchNotes: string[];
  rateLimit: HfRateLimitInfo | null;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const hasControl = (s: string) => { for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (c < 32 || c === 127) return true; } return false; };
const posInt = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER ? Math.floor(v) : null);
const strOpt = (v: unknown, max = 120): string | undefined => (typeof v === 'string' && v.trim() && v.length <= max && !hasControl(v) ? v.trim() : undefined);

/** Parse IETF Ratelimit / Ratelimit-Policy / Retry-After strings into structured rate-limit info. */
export function parseRateLimitMeta(meta: Pick<HubResponseMeta, 'rateLimit' | 'rateLimitPolicy' | 'retryAfter'>): HfRateLimitInfo | null {
  const rl = meta.rateLimit;
  const pol = meta.rateLimitPolicy;
  const ra = meta.retryAfter;
  if (!rl && !pol && !ra) return null;
  let bucket: HfRateBucket | null = null;
  let remaining: number | null = null;
  let resetSeconds: number | null = null;
  let limit: number | null = null;
  let retryAfterSeconds: number | null = null;
  if (rl) {
    const bm = /"(api|resolvers)"/i.exec(rl);
    if (bm) bucket = bm[1]!.toLowerCase() as HfRateBucket;
    const rm = /\br=(\d+)/i.exec(rl);
    if (rm) remaining = Number(rm[1]);
    else if (/^\d+$/.test(rl.trim())) remaining = Number(rl.trim());
    const tm = /\bt=(\d+)/i.exec(rl);
    if (tm) resetSeconds = Number(tm[1]);
  }
  if (pol) {
    const bm = /"(api|resolvers)"/i.exec(pol);
    if (!bucket && bm) bucket = bm[1]!.toLowerCase() as HfRateBucket;
    const qm = /\bq=(\d+)/i.exec(pol);
    if (qm) limit = Number(qm[1]);
  }
  if (ra) {
    if (/^\d+$/.test(ra.trim())) retryAfterSeconds = Number(ra.trim());
    else {
      const ts = Date.parse(ra);
      if (!Number.isNaN(ts)) retryAfterSeconds = Math.max(0, Math.ceil((ts - Date.now()) / 1000));
    }
  }
  return { bucket, remaining, limit, resetSeconds, retryAfterSeconds, raw: [rl, pol].filter(Boolean).join(' | ') || undefined };
}

/** Parse IETF Ratelimit / Ratelimit-Policy / Retry-After headers returned by Hugging Face. */
export function parseRateLimitHeaders(headers: Headers): HfRateLimitInfo | null {
  return parseRateLimitMeta({
    rateLimit: headers.get('ratelimit') ?? headers.get('x-ratelimit-remaining'),
    rateLimitPolicy: headers.get('ratelimit-policy'),
    retryAfter: headers.get('retry-after'),
  });
}

/**
 * Fetch one tiny pinned JSON file (config.json, params.json, adapter_config.json, model_index.json,
 * model.safetensors.index.json) at an immutable 40-hex commit through server/local/hub.ts's fetchHubFile().
 */
async function fetchPinnedJsonFile(
  repo: string,
  sha: string,
  filePath: string,
  opts: HfInspectOptions,
  maxBytes: number,
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; reason: string }> {
  if (!isCommit(sha)) return { ok: false, reason: `${filePath}: skipped without a pinned 40-hex commit.` };
  if (opts.signal?.aborted) return { ok: false, reason: `${filePath}: cancelled.` };
  if (opts.rateCoordinator) await opts.rateCoordinator.beforeRequest('resolvers', opts.signal);
  const got = await fetchHubFile(repo, sha, filePath, {
    hubBase: opts.hubBase,
    fetch: opts.fetch,
    timeoutMs: opts.timeoutMs,
    signal: opts.signal,
    maxBytes,
    accept: 'application/json',
    tooLargeMessage: `${filePath}: exceeds ${Math.round(maxBytes / 1024)} KiB cap.`,
    onMeta: (meta) => { opts.rateCoordinator?.observe('resolvers', parseRateLimitMeta(meta), meta.status); },
  });
  if (!got.ok) {
    if (got.code === 'NOT_FOUND') return { ok: false, reason: `${filePath}: not present (404).` };
    if (got.code === 'PROVIDER_REFUSED') return { ok: false, reason: `${filePath}: requires Hugging Face authentication (${got.status ?? 403}).` };
    if (got.reason.includes('does not follow')) return { ok: false, reason: `${filePath}: redirect refused (disallowed destination or hop limit).` };
    return { ok: false, reason: `${filePath}: ${got.reason}` };
  }
  let parsed: unknown;
  try { parsed = JSON.parse(got.data.toString('utf8')); } catch { return { ok: false, reason: `${filePath}: not valid JSON.` }; }
  if (!isObj(parsed)) return { ok: false, reason: `${filePath}: top-level JSON is not an object.` };
  return { ok: true, data: parsed };
}

function parseTransformersConfig(raw: Record<string, unknown>): HfTransformersConfig {
  const pick = (o: Record<string, unknown>): HfTransformersConfig => {
    const qRaw = isObj(o.quantization_config) ? o.quantization_config : undefined;
    const quantMethod = qRaw ? strOpt(qRaw.quant_method, 40) : undefined;
    const quantBits = qRaw ? posInt(qRaw.bits) ?? undefined : undefined;
    const archs = Array.isArray(o.architectures) ? o.architectures.filter((a): a is string => typeof a === 'string' && a.length <= 120 && !hasControl(a)).slice(0, 8) : undefined;
    const layerTypes = Array.isArray(o.layer_types) ? o.layer_types.filter((t): t is string => typeof t === 'string' && t.length <= 40 && !hasControl(t)).slice(0, 256) : undefined;
    const hybridPattern = typeof o.hybrid_override_pattern === 'string' && o.hybrid_override_pattern.length <= 256 && !hasControl(o.hybrid_override_pattern) ? o.hybrid_override_pattern : undefined;
    const hiddenSize = posInt(o.hidden_size) ?? posInt(o.dim) ?? posInt(o.n_embd) ?? posInt(o.d_model) ?? undefined;
    const numLayers = posInt(o.num_hidden_layers) ?? posInt(o.n_layers) ?? posInt(o.n_layer) ?? posInt(o.num_layers) ?? undefined;
    const numAttnHeads = posInt(o.num_attention_heads) ?? posInt(o.n_heads) ?? posInt(o.n_head) ?? undefined;
    const numKvHeads = posInt(o.num_key_value_heads) ?? posInt(o.n_kv_heads) ?? posInt(o.num_kv_heads) ?? undefined;
    const numGlobalKvHeads = posInt(o.num_global_key_value_heads) ?? undefined;
    const headDim = posInt(o.head_dim) ?? undefined;
    const globalHeadDim = posInt(o.global_head_dim) ?? undefined;
    const attentionKEqV = o.attention_k_eq_v === true ? true : undefined;
    const numKvSharedLayers = posInt(o.num_kv_shared_layers) ?? undefined;
    const maxPos = posInt(o.max_position_embeddings) ?? posInt(o.max_seq_len) ?? posInt(o.n_positions) ?? undefined;
    const fullInterval = posInt(o.full_attention_interval) ?? undefined;
    const attnPeriod = posInt(o.attn_layer_period) ?? undefined;
    const swPattern = posInt(o.sliding_window_pattern) ?? undefined;
    const kvLoraRank = posInt(o.kv_lora_rank) ?? undefined;
    const qkRopeHeadDim = posInt(o.qk_rope_head_dim) ?? undefined;
    const numExperts = posInt(o.num_local_experts) ?? posInt(o.num_experts) ?? posInt(o.n_routed_experts) ?? undefined;
    const expertsPerTok = posInt(o.num_experts_per_tok) ?? posInt(o.num_selected_experts) ?? posInt(o.top_k) ?? undefined;
    const sw = o.sliding_window === null ? null : posInt(o.sliding_window) ?? undefined;
    const useSw = typeof o.use_sliding_window === 'boolean' ? o.use_sliding_window : undefined;
    return {
      ...(strOpt(o.model_type, 60) ? { model_type: strOpt(o.model_type, 60) } : {}),
      ...(archs?.length ? { architectures: archs } : {}),
      ...(hiddenSize ? { hidden_size: hiddenSize } : {}),
      ...(numLayers ? { num_hidden_layers: numLayers } : {}),
      ...(numAttnHeads ? { num_attention_heads: numAttnHeads } : {}),
      ...(numKvHeads ? { num_key_value_heads: numKvHeads } : {}),
      ...(numGlobalKvHeads ? { num_global_key_value_heads: numGlobalKvHeads } : {}),
      ...(headDim ? { head_dim: headDim } : {}),
      ...(globalHeadDim ? { global_head_dim: globalHeadDim } : {}),
      ...(attentionKEqV ? { attention_k_eq_v: true } : {}),
      ...(numKvSharedLayers ? { num_kv_shared_layers: numKvSharedLayers } : {}),
      ...(maxPos ? { max_position_embeddings: maxPos } : {}),
      ...(sw !== undefined ? { sliding_window: sw } : {}),
      ...(useSw !== undefined ? { use_sliding_window: useSw } : {}),
      ...(swPattern ? { sliding_window_pattern: swPattern } : {}),
      ...(numExperts ? { num_local_experts: numExperts } : {}),
      ...(expertsPerTok ? { num_experts_per_tok: expertsPerTok } : {}),
      ...(fullInterval ? { full_attention_interval: fullInterval } : {}),
      ...(attnPeriod ? { attn_layer_period: attnPeriod } : {}),
      ...(kvLoraRank ? { kv_lora_rank: kvLoraRank } : {}),
      ...(qkRopeHeadDim ? { qk_rope_head_dim: qkRopeHeadDim } : {}),
      ...(hybridPattern ? { hybrid_override_pattern: hybridPattern } : {}),
      ...(layerTypes?.length ? { layer_types: layerTypes } : {}),
      ...(quantMethod || quantBits ? { quantization_config: { ...(quantMethod ? { quant_method: quantMethod } : {}), ...(quantBits ? { bits: quantBits } : {}) } } : {}),
      ...(isObj(o.vision_config) ? { vision_config: { present: true } } : {}),
    };
  };
  const top = pick(raw);
  const subText = isObj(raw.text_config) ? raw.text_config : isObj(raw.llm_config) ? raw.llm_config : isObj(raw.language_config) ? raw.language_config : undefined;
  if (subText) top.text_config = pick(subText);
  return top;
}

function parseAdapterConfig(raw: Record<string, unknown>): HfAdapterConfig {
  return {
    ...(strOpt(raw.peft_type, 40) ? { peft_type: strOpt(raw.peft_type, 40) } : {}),
    ...(strOpt(raw.base_model_name_or_path, 200) ? { base_model_name_or_path: strOpt(raw.base_model_name_or_path, 200) } : {}),
    ...(posInt(raw.r) ? { r: posInt(raw.r)! } : {}),
  };
}

function parseModelIndex(raw: Record<string, unknown>): HfModelIndex {
  const className = strOpt(raw._class_name, 80);
  const components: string[] = [];
  for (const [k, v] of Object.entries(raw)) {
    if (k.startsWith('_') || k === 'components') continue;
    if (Array.isArray(v) && v.length >= 2 && typeof v[0] === 'string' && v[1] !== null) components.push(k);
  }
  return { ...(className ? { _class_name: className } : {}), ...(components.length ? { components: [...new Set(components)] } : {}) };
}

/**
 * Inspect ANY Hugging Face repository (by owner/repo or https://huggingface.co/... URL) without downloading model weights.
 * Delegates every HTTP read directly to server/local/hub.ts (hubFiles, fetchHubFile, hubHeader) with the caller's
 * AbortSignal kept connected through every response body (N1) and single capped listing read (N2).
 */
export async function hfInspectRepo(target: string, opts: HfInspectOptions = {}): Promise<HfInspectResult> {
  if (opts.signal?.aborted) throw coded('Inspection timed out or was cancelled.', 'TIMEOUT');
  const parsedTarget = parseHfTarget(target);
  if (!parsedTarget.ok) throw coded(parsedTarget.reason, 'BAD_REQUEST');
  const repo = parsedTarget.repo;
  const revision = opts.revision ?? parsedTarget.revision;
  if (revision !== undefined) {
    const badRev = revisionProblem(revision);
    if (badRev) throw coded(badRev, 'BAD_REQUEST');
  }

  const pre = opts.prefetched && opts.prefetched.listing.repo.toLowerCase() === repo.toLowerCase() ? opts.prefetched : undefined;
  if (opts.rateCoordinator && !pre) await opts.rateCoordinator.beforeRequest('api', opts.signal);
  if (opts.signal?.aborted) throw coded('Inspection timed out or was cancelled.', 'TIMEOUT');

  let rateLimit: HfRateLimitInfo | null = null;
  let lastApiStatus = 0;

  let listing;
  if (pre) listing = pre.listing;
  else try {
    listing = await hubFiles(repo, revision, {
      hubBase: opts.hubBase,
      fetch: opts.fetch,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
      includeExtra: true,
      onMeta: (meta) => {
        lastApiStatus = meta.status;
        rateLimit = parseRateLimitMeta(meta);
        opts.rateCoordinator?.observe('api', rateLimit, meta.status);
      },
      retry: {
        maxRetries: opts.maxRetries ?? 1,
        maxRetryWaitMs: opts.maxRetryWaitMs ?? 5_000,
        sleep: opts.sleep ?? abortableSleep,
        onRetry: () => opts.rateCoordinator?.recordRetryRecovery(),
      },
    });
  } catch (err) {
    if (opts.signal?.aborted) throw coded('Inspection timed out or was cancelled.', 'TIMEOUT');
    const code = (err as { code?: string } | null)?.code;
    if (code === 'RATE_LIMITED' || code === 'BAD_REQUEST' || code === 'TOO_LARGE' || code === 'NOT_FOUND' || code === 'TIMEOUT') throw err;
    if (lastApiStatus === 401) throw coded('Repository does not exist, or is private/gated (Hugging Face returned HTTP 401 without authentication).', 'PROVIDER_REFUSED');
    if (lastApiStatus === 403) throw coded('Repository is gated or private (Hugging Face returned HTTP 403 without authentication).', 'PROVIDER_REFUSED');
    throw err;
  }

  const sha = HEX40.test(listing.sha) ? listing.sha.toLowerCase() : null;
  if (sha && opts.cache) {
    const hit = opts.cache.get(repo, sha, { requireGgufHeader: !opts.skipGgufHeader });
    if (hit) {
      return { inspection: hit.inspection, fromCache: true, metadataSources: hit.metadataSources, fetchNotes: hit.fetchNotes, rateLimit };
    }
  }

  const metadataSources: string[] = ['hf-api:models'];
  const fetchNotes: string[] = [];
  const gated = listing.gated;
  const licence = listing.licence;
  const extra = listing.extra;
  const pipelineTag = extra?.pipelineTag ?? null;
  const libraryName = extra?.libraryName ?? null;
  const tags = extra?.tags ?? [];
  const baseModel = extra?.baseModel ?? null;
  const safetensors = extra?.safetensors ?? null;
  const hfGguf: HfRepoInspection['hfGguf'] = listing.stated
    ? {
      ...(listing.stated.parameters !== undefined ? { total: listing.stated.parameters } : {}),
      ...(listing.stated.architecture !== undefined ? { architecture: listing.stated.architecture } : {}),
      ...(listing.stated.contextTokens !== undefined ? { contextLength: listing.stated.contextTokens } : {}),
    }
    : null;
  const siblings: HfSiblingMeta[] = listing.files.map((f) => ({ path: f.path, bytes: f.bytes, sha256: f.sha256 }));
  const hasFile = (name: string) => siblings.some((s) => s.path.toLowerCase() === name.toLowerCase());

  let transformersConfig: HfTransformersConfig | null = null;
  let adapterConfig: HfAdapterConfig | null = null;
  let modelIndex: HfModelIndex | null = null;
  let ggufHeader: HfRepoInspection['ggufHeader'] = null;

  // the open's own first megabyte, whatever the repository's gate (M1, review of 2026-11-24): on the owner's page a gated
  // repository's header is read with his token (decision G1), and its inspection is his own answer: it is never kept
  // (assess.ts keepCopy) and never reaches an agent path. Never read twice.
  if (pre) {
    if (pre.header?.facts) { ggufHeader = pre.header.facts; metadataSources.push(`hf-range-1mb:${pre.header.file}`); }
    else if (pre.header?.problem) fetchNotes.push(`GGUF header (${pre.header.file}): ${pre.header.problem}`);
  }
  // the tiny JSON files are read without a sign-in, so not for a gated or private repository (they would only be refused)
  if (opts.noFurtherReads) fetchNotes.push('The repository\'s small configuration files were not read: its open was kept inside its time limit.');
  if (sha && !gated && !listing.private && !opts.noFurtherReads) {
    if (hasFile('config.json')) {
      const cfg = await fetchPinnedJsonFile(repo, sha, 'config.json', opts, CONFIG_MAX_BYTES);
      if (cfg.ok) { transformersConfig = parseTransformersConfig(cfg.data); metadataSources.push('hf-file:config.json'); }
      else fetchNotes.push(cfg.reason);
    } else if (hasFile('params.json')) {
      const prm = await fetchPinnedJsonFile(repo, sha, 'params.json', opts, CONFIG_MAX_BYTES);
      if (prm.ok) { transformersConfig = parseTransformersConfig(prm.data); metadataSources.push('hf-file:params.json'); }
      else fetchNotes.push(prm.reason);
    }
    if (opts.signal?.aborted) throw coded('Inspection timed out or was cancelled.', 'TIMEOUT');
    if (hasFile('adapter_config.json')) {
      const ad = await fetchPinnedJsonFile(repo, sha, 'adapter_config.json', opts, CONFIG_MAX_BYTES);
      if (ad.ok) { adapterConfig = parseAdapterConfig(ad.data); metadataSources.push('hf-file:adapter_config.json'); }
      else fetchNotes.push(ad.reason);
    }
    if (hasFile('model_index.json')) {
      const mi = await fetchPinnedJsonFile(repo, sha, 'model_index.json', opts, CONFIG_MAX_BYTES);
      if (mi.ok) { modelIndex = parseModelIndex(mi.data); metadataSources.push('hf-file:model_index.json'); }
      else fetchNotes.push(mi.reason);
    }
    const hasWeightSizes = siblings.some((s) => /\.(safetensors|gguf|bin|onnx)$/i.test(s.path) && s.bytes && s.bytes > 0);
    if (!hasWeightSizes && hasFile('model.safetensors.index.json')) {
      const idx = await fetchPinnedJsonFile(repo, sha, 'model.safetensors.index.json', opts, INDEX_MAX_BYTES);
      if (idx.ok) {
        const meta = isObj(idx.data.metadata) ? idx.data.metadata : undefined;
        const totalSize = posInt(meta?.total_size);
        if (totalSize) {
          siblings.push({ path: 'model.safetensors', bytes: totalSize, sha256: null });
          metadataSources.push('hf-file:model.safetensors.index.json');
        }
      } else fetchNotes.push(idx.reason);
    }
    if (opts.signal?.aborted) throw coded('Inspection timed out or was cancelled.', 'TIMEOUT');
    const hasGguf = siblings.some((s) => s.path.toLowerCase().endsWith('.gguf'));
    if (!pre && hasGguf && !opts.skipGgufHeader) {
      const auxGgufRe = /(?:^|[-_/])(mmproj|imatrix|mtp|dflash\d*|draft|eagle\d*|medusa|lora|adapter|control|vector|tokenizer|detokenizer|vocoder|embd|vision|vae|clip|t5|encoder)(?:[-_.]|$)/i;
      const mainFiles = siblings.filter((s) => s.path.toLowerCase().endsWith('.gguf') && !auxGgufRe.test(s.path));
      const candidateFiles = mainFiles.length ? mainFiles : siblings;
      const subListing = { ...listing, files: candidateFiles.map((s) => ({ path: s.path, bytes: s.bytes, sha256: s.sha256 ?? null })) };
      const pickPath = headerFileOf(subListing) ?? hubChoices(subListing.files).choices.find((c) => c.files[0]?.path.toLowerCase().endsWith('.gguf'))?.files[0]?.path;
      if (pickPath) {
        if (opts.rateCoordinator) await opts.rateCoordinator.beforeRequest('resolvers', opts.signal);
        const h = await hubHeader(repo, sha, pickPath, {
          hubBase: opts.hubBase,
          fetch: opts.fetch,
          timeoutMs: opts.timeoutMs,
          signal: opts.signal,
          onMeta: (meta) => { opts.rateCoordinator?.observe('resolvers', parseRateLimitMeta(meta), meta.status); },
        });
        if (opts.signal?.aborted) throw coded('Inspection timed out or was cancelled.', 'TIMEOUT');
        if (h.facts) { ggufHeader = h.facts; metadataSources.push(`hf-range-1mb:${pickPath}`); }
        else if (h.problem) fetchNotes.push(`GGUF header (${pickPath}): ${h.problem}`);
      }
    }
  } else if (gated || listing.private) {
    fetchNotes.push(`Repository is ${gated ? `gated (${gated})` : 'private'}; config files${pre ? '' : ' and GGUF Range headers'} were not requested without authentication.`);
  }

  const inspection: HfRepoInspection = {
    repo,
    sha,
    gated,
    licence,
    pipelineTag,
    libraryName,
    tags,
    baseModel,
    siblings,
    safetensors,
    hfGguf,
    ggufHeader,
    transformersConfig,
    adapterConfig,
    modelIndex,
  };

  if (sha && opts.cache) {
    opts.cache.put({ repo, sha, inspection, metadataSources, fetchNotes, skippedGgufHeader: !!opts.skipGgufHeader });
  }
  return { inspection, fromCache: false, metadataSources, fetchNotes, rateLimit };
}
