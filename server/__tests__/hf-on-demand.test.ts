import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { HardwareProfile } from '../../shared/local-hardware.js';
import { HfRevisionCache } from '../local/hf-cache.js';
import { HfRateCoordinator, parseRateLimitHeaders } from '../local/hf-inspect.js';
import { LocalIntelligenceStore } from '../local/intelligence.js';
import { OnDemandAssessmentService } from '../local/hf-on-demand.js';

const GIB = 1024 ** 3;
const SHA_A = '1111111111111111111111111111111111111111';
const SHA_B = '2222222222222222222222222222222222222222';

const HW_4090: HardwareProfile = {
  at: '2026-11-23T00:00:00Z',
  tookMs: 5,
  platform: 'win32',
  left: [],
  routes: [],
  sources: [],
  memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 52 * GIB, source: 'node-os' } },
  gpus: [{
    id: 'gpu0', name: 'NVIDIA GeForce RTX 4090', vendor: 'nvidia', vendorId: null, deviceId: null, driver: null,
    integrated: { value: false, source: 'nvidia-smi' },
    dedicatedTotalBytes: { value: 24 * GIB, source: 'nvidia-smi' },
    dedicatedFreeBytes: { value: 22.5 * GIB, source: 'nvidia-smi' },
    dedicatedUsedBytes: { value: 1.5 * GIB, source: 'nvidia-smi' },
  }],
  notes: [],
};

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const dirs: string[] = [];
const makeTempDir = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-ondemand-test-'));
  dirs.push(d);
  return d;
};

afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('OnDemandAssessmentService (dependable arbitrary repo inspection)', () => {
  it('inspects unseen HF URLs, extracts quant hint from blob URL, coalesces concurrent requests, and updates on new revision', async () => {
    const dir = makeTempDir();
    let currentSha = SHA_A;
    let apiCalls = 0;

    const fakeFetch = async (url: string): Promise<Response> => {
      if (url.includes('/api/models/acme/Unseen-8B-GGUF')) {
        apiCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return makeJsonResponse({
          id: 'acme/Unseen-8B-GGUF',
          sha: currentSha,
          gated: false,
          pipeline_tag: 'text-generation',
          library_name: 'gguf',
          tags: ['gguf', 'license:apache-2.0'],
          siblings: [
            { rfilename: 'Unseen-8B-Q4_K_M.gguf', size: Math.round(4.9 * GIB) },
            { rfilename: 'Unseen-8B-Q8_0.gguf', size: Math.round(8.5 * GIB) },
            { rfilename: 'config.json', size: 512 },
          ],
        });
      }
      if (url.includes('/config.json')) {
        return makeJsonResponse({
          model_type: 'llama',
          num_hidden_layers: 32,
          num_attention_heads: 32,
          num_key_value_heads: 8,
          hidden_size: 4096,
          max_position_embeddings: 131072,
        });
      }
      return new Response('not found', { status: 404 });
    };

    const cache = new HfRevisionCache({ dataDir: dir });
    const intelligence = new LocalIntelligenceStore({ dataDir: dir });
    const svc = new OnDemandAssessmentService({
      cache,
      intelligence,
      inspectDefaults: { fetch: fakeFetch, hubBase: 'https://huggingface.co' },
    });

    // 3 concurrent calls to the same repo coalesce into 1 API call!
    const url = 'https://huggingface.co/acme/Unseen-8B-GGUF/blob/main/Unseen-8B-Q8_0.gguf';
    const [r1, r2, r3] = await Promise.all([
      svc.assess(url, HW_4090, { skipGgufHeader: true, requestedContextTokens: 32768 }),
      svc.assess(url, HW_4090, { skipGgufHeader: true, requestedContextTokens: 32768 }),
      svc.assess(url, HW_4090, { skipGgufHeader: true, requestedContextTokens: 32768 }),
    ]);
    expect(apiCalls).toBe(1);
    expect(r1.canRun.verdict).toBe('likely-compatible');
    expect(r1.howToRun.recommendedQuantization).toBe('Q8_0');
    expect(r1.provenance.sha).toBe(SHA_A);
    expect(r2.provenance.sha).toBe(SHA_A);
    expect(r3.provenance.sha).toBe(SHA_A);

    // Offline-only mode hits O(1) .ref.json cache with zero network traffic
    const offline = await svc.assess('acme/Unseen-8B-GGUF', HW_4090, { offlineOnly: true, requestedContextTokens: 32768 });
    expect(apiCalls).toBe(1);
    expect(offline.provenance.cacheStatus).toBe('cached-offline-stale');
    expect(offline.provenance.offlineNotice).toMatch(/Offline mode/i);
    expect(offline.canRun.verdict).toBe('likely-compatible');

    // Repo pushes a new revision SHA_B -> live inspect refreshes automatically
    currentSha = SHA_B;
    const updated = await svc.assess('acme/Unseen-8B-GGUF', HW_4090, { skipGgufHeader: true, requestedContextTokens: 32768 });
    expect(updated.provenance.sha).toBe(SHA_B);
    expect(updated.provenance.cacheStatus).toBe('live');
  });

  it('gracefully handles 404, 403 gated, dataset/spaces URLs, offline outage fallback, and corrupt cache recovery', async () => {
    const dir = makeTempDir();
    let simulateOutage = false;

    const fakeFetch = async (url: string): Promise<Response> => {
      if (simulateOutage) throw new Error('ECONNRESET: network unreachable');
      if (url.includes('acme/Deleted-Model')) return new Response('Not Found', { status: 404 });
      if (url.includes('acme/Private-Gated')) return new Response('Forbidden', { status: 403 });
      if (url.includes('/api/models/acme/Cached-7B')) {
        return makeJsonResponse({
          id: 'acme/Cached-7B',
          sha: SHA_A,
          gated: false,
          pipeline_tag: 'text-generation',
          library_name: 'gguf',
          siblings: [{ rfilename: 'Cached-7B-Q4_K_M.gguf', size: Math.round(4.4 * GIB) }, { rfilename: 'config.json', size: 256 }],
        });
      }
      if (url.includes('/config.json')) {
        return makeJsonResponse({ model_type: 'qwen2', num_hidden_layers: 28, num_attention_heads: 28, num_key_value_heads: 4, hidden_size: 3584, max_position_embeddings: 32768 });
      }
      return new Response('Not Found', { status: 404 });
    };

    const cache = new HfRevisionCache({ dataDir: dir });
    const intelligence = new LocalIntelligenceStore({ dataDir: dir });
    const svc = new OnDemandAssessmentService({
      cache,
      intelligence,
      inspectDefaults: { fetch: fakeFetch, hubBase: 'https://huggingface.co' },
    });

    // Dataset URL rejected cleanly
    const ds = await svc.assess('https://huggingface.co/datasets/wikimedia/wikipedia', HW_4090);
    expect(ds.canRun.verdict).toBe('unsupported-runtime');
    expect(ds.canRun.failureCategory).toBe('non-standalone');

    // 404 deleted repo
    const missing = await svc.assess('acme/Deleted-Model', HW_4090);
    expect(missing.canRun.verdict).toBe('unknown-missing-evidence');
    expect(missing.canRun.failureCategory).toBe('unavailable-or-offline');

    // 403 gated repo
    const gated = await svc.assess('acme/Private-Gated', HW_4090);
    expect(gated.canRun.verdict).toBe('unknown-missing-evidence');
    expect(gated.canRun.failureCategory).toBe('gated-access');

    // Populate cache while online, then simulate total network outage -> falls back to cached snapshot!
    const online = await svc.assess('acme/Cached-7B', HW_4090, { skipGgufHeader: true, requestedContextTokens: 32768 });
    expect(online.provenance.cacheStatus).toBe('live');

    simulateOutage = true;
    const fallback = await svc.assess('acme/Cached-7B', HW_4090, { skipGgufHeader: true, requestedContextTokens: 32768 });
    expect(fallback.provenance.cacheStatus).toBe('cached-offline-stale');
    expect(fallback.provenance.offlineNotice).toMatch(/cached assessment/i);
    expect(fallback.canRun.verdict).toBe('likely-compatible');

    // Uncached repo during outage -> structured unavailable assessment
    const uncachedOutage = await svc.assess('acme/Never-Cached', HW_4090);
    expect(uncachedOutage.provenance.cacheStatus).toBe('unavailable');
    expect(uncachedOutage.canRun.failureCategory).toBe('unavailable-or-offline');

    // Corrupt cache file -> auto-heals cleanly without throwing
    const shardRoot = cache.folder();
    for (const sub of fs.readdirSync(shardRoot)) {
      const subDir = path.join(shardRoot, sub);
      if (!fs.statSync(subDir).isDirectory()) continue;
      for (const f of fs.readdirSync(subDir)) {
        if (/^[0-9a-f]{32}\.json$/.test(f)) fs.writeFileSync(path.join(subDir, f), '{corrupt', 'utf8');
      }
    }
    expect(cache.getLatest('acme/Cached-7B')).toBeNull();
    expect((cache.stats().corruptRecoveries ?? 0)).toBeGreaterThanOrEqual(1);
  });

  it('compares and ranks multiple arbitrary repositories cleanly', async () => {
    const dir = makeTempDir();
    const fakeFetch = async (url: string): Promise<Response> => {
      if (url.includes('/api/models/acme/Small-7B')) {
        return makeJsonResponse({
          id: 'acme/Small-7B', sha: SHA_A, gated: false, pipeline_tag: 'text-generation', library_name: 'gguf',
          siblings: [{ rfilename: 'Small-7B-Q4_K_M.gguf', size: Math.round(4.5 * GIB) }, { rfilename: 'config.json', size: 200 }],
        });
      }
      if (url.includes('/api/models/acme/TooBig-405B')) {
        return makeJsonResponse({
          id: 'acme/TooBig-405B', sha: SHA_B, gated: false, pipeline_tag: 'text-generation', library_name: 'gguf',
          siblings: [{ rfilename: 'TooBig-405B-Q4_K_M.gguf', size: Math.round(230 * GIB) }, { rfilename: 'config.json', size: 200 }],
        });
      }
      if (url.includes('/config.json')) {
        return makeJsonResponse({ model_type: 'llama', num_hidden_layers: 32, num_attention_heads: 32, num_key_value_heads: 8, hidden_size: 4096, max_position_embeddings: 32768 });
      }
      return new Response('Not Found', { status: 404 });
    };
    const svc = new OnDemandAssessmentService({
      cache: new HfRevisionCache({ dataDir: dir }),
      intelligence: new LocalIntelligenceStore({ dataDir: dir }),
      inspectDefaults: { fetch: fakeFetch, hubBase: 'https://huggingface.co' },
    });
    const ranked = await svc.compare(['acme/TooBig-405B', 'acme/Small-7B'], HW_4090, { skipGgufHeader: true, requestedContextTokens: 32768 });
    expect(ranked.map((r) => r.provenance.repo)).toEqual(['acme/Small-7B', 'acme/TooBig-405B']);
    expect(ranked[0]!.canRun.verdict).toBe('likely-compatible');
    expect(ranked[1]!.canRun.verdict).toBe('insufficient-resources');
  });

  it('M5: enforces one overall deadline with real AbortSignal cancellation (including rate pauses), caps parallel inspections, and coalesces refresh calls', async () => {
    const dir = makeTempDir();
    let aborted = false;
    const hangingFetch = async (_url: string, init?: RequestInit): Promise<Response> => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        aborted = true;
        reject(new DOMException('Aborted', 'AbortError'));
      });
    });

    const svcSlow = new OnDemandAssessmentService({
      cache: new HfRevisionCache({ dataDir: dir }),
      intelligence: new LocalIntelligenceStore({ dataDir: dir }),
      defaultDeadlineMs: 80,
      inspectDefaults: { fetch: hangingFetch, hubBase: 'https://huggingface.co' },
    });
    const t0 = Date.now();
    const timedOut = await svcSlow.assess('acme/Slow-Model', HW_4090, { skipGgufHeader: true });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(aborted).toBe(true);
    expect(timedOut.provenance.cacheStatus).toBe('unavailable');
    expect(timedOut.canRun.headline).toMatch(/timed out/i);

    // Rate-limit pause (300s) is cancelled immediately by deadlineMs instead of sleeping 300 seconds
    const rate = new HfRateCoordinator();
    rate.observe('api', parseRateLimitHeaders(new Headers({ ratelimit: '"api";r=0;t=300', 'ratelimit-policy': '"api";q=500;w=300' })), 200);
    const svcPaused = new OnDemandAssessmentService({
      cache: new HfRevisionCache({ dataDir: dir }),
      intelligence: new LocalIntelligenceStore({ dataDir: dir }),
      rateCoordinator: rate,
      defaultDeadlineMs: 80,
      inspectDefaults: { fetch: async () => makeJsonResponse({}), hubBase: 'https://huggingface.co' },
    });
    const t1 = Date.now();
    const pauseAborted = await svcPaused.assess('acme/Rate-Paused', HW_4090, { skipGgufHeader: true });
    expect(Date.now() - t1).toBeLessThan(2000);
    expect(pauseAborted.provenance.cacheStatus).toBe('unavailable');

    // Concurrency cap: maxConcurrentInspections=2 across 5 distinct repos never exceeds 2 active upstream calls
    let active = 0;
    let peakActive = 0;
    let refreshCalls = 0;
    const cappedFetch = async (url: string): Promise<Response> => {
      if (url.includes('/api/models/')) {
        if (url.includes('acme/Coalesce-Refresh')) refreshCalls += 1;
        active += 1;
        peakActive = Math.max(peakActive, active);
        await new Promise((r) => setTimeout(r, 25));
        active -= 1;
        const repoMatch = url.match(/\/api\/models\/([^?]+)/);
        const repoId = repoMatch ? decodeURIComponent(repoMatch[1]!) : 'acme/r';
        return makeJsonResponse({
          id: repoId,
          sha: SHA_A,
          gated: false,
          pipeline_tag: 'text-generation',
          library_name: 'gguf',
          siblings: [{ rfilename: 'm-Q4_K_M.gguf', size: Math.round(4 * GIB) }],
        });
      }
      return new Response('Not Found', { status: 404 });
    };
    const svcCapped = new OnDemandAssessmentService({
      cache: new HfRevisionCache({ dataDir: dir }),
      intelligence: new LocalIntelligenceStore({ dataDir: dir }),
      maxConcurrentInspections: 2,
      inspectDefaults: { fetch: cappedFetch, hubBase: 'https://huggingface.co' },
    });
    await Promise.all([
      svcCapped.assess('acme/Cap-1', HW_4090, { skipGgufHeader: true }),
      svcCapped.assess('acme/Cap-2', HW_4090, { skipGgufHeader: true }),
      svcCapped.assess('acme/Cap-3', HW_4090, { skipGgufHeader: true }),
      svcCapped.assess('acme/Cap-4', HW_4090, { skipGgufHeader: true }),
      svcCapped.assess('acme/Cap-5', HW_4090, { skipGgufHeader: true }),
    ]);
    expect(peakActive).toBeLessThanOrEqual(2);

    // Concurrent refresh=true calls for the same repo still coalesce into 1 upstream call
    await Promise.all([
      svcCapped.assess('acme/Coalesce-Refresh', HW_4090, { skipGgufHeader: true, refresh: true }),
      svcCapped.assess('acme/Coalesce-Refresh', HW_4090, { skipGgufHeader: true, refresh: true }),
      svcCapped.assess('acme/Coalesce-Refresh', HW_4090, { skipGgufHeader: true, refresh: true }),
    ]);
    expect(refreshCalls).toBe(1);
  });

  it('M8: never serves an offline cached snapshot under a mismatched requested revision', async () => {
    const dir = makeTempDir();
    const cache = new HfRevisionCache({ dataDir: dir });
    cache.put({
      repo: 'acme/Rev-Test',
      sha: SHA_A,
      inspection: { repo: 'acme/Rev-Test', sha: SHA_A, pipelineTag: 'text-generation', libraryName: 'gguf', siblings: [{ path: 'm-Q4_K_M.gguf', bytes: Math.round(4 * GIB) }] },
      metadataSources: ['hf-api'],
      fetchNotes: [],
    });
    const svc = new OnDemandAssessmentService({
      cache,
      intelligence: new LocalIntelligenceStore({ dataDir: dir }),
      inspectDefaults: { fetch: async () => new Response('offline', { status: 500 }), hubBase: 'https://huggingface.co' },
    });
    // Asking offline for a different revision SHA_B or non-main branch must NOT return SHA_A silently
    const wrongSha = await svc.assess(`https://huggingface.co/acme/Rev-Test/tree/${SHA_B}`, HW_4090, { offlineOnly: true });
    expect(wrongSha.provenance.cacheStatus).toBe('unavailable');
    expect(wrongSha.canRun.failureCategory).toBe('unavailable-or-offline');

    const wrongBranch = await svc.assess('https://huggingface.co/acme/Rev-Test/tree/experimental-v2', HW_4090, { offlineOnly: true });
    expect(wrongBranch.provenance.cacheStatus).toBe('unavailable');
    expect(wrongBranch.canRun.headline).toMatch(/experimental-v2/i);
  });

  it('N1 + N3: cancels stalled response bodies after headers, frees the semaphore slot, and never joins an abandoned inflight inspection', async () => {
    const dir = makeTempDir();
    let repoAttempts = 0;
    const stalledThenHealthyFetch = async (url: string): Promise<Response> => {
      if (url.includes('acme/Stalled-Body')) {
        repoAttempts += 1;
        if (repoAttempts === 1) {
          // 200 headers arrive immediately, then the listing body stalls forever!
          const stalled = new ReadableStream<Uint8Array>({
            start(ctrl) { ctrl.enqueue(new TextEncoder().encode('{"sha":')); },
          });
          return new Response(stalled, { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return makeJsonResponse({
          id: 'acme/Stalled-Body',
          sha: SHA_A,
          gated: false,
          pipeline_tag: 'text-generation',
          library_name: 'gguf',
          siblings: [{ rfilename: 'm-Q4_K_M.gguf', size: Math.round(4 * GIB) }],
        });
      }
      if (url.includes('acme/Healthy-Next')) {
        return makeJsonResponse({
          id: 'acme/Healthy-Next',
          sha: SHA_B,
          gated: false,
          pipeline_tag: 'text-generation',
          library_name: 'gguf',
          siblings: [{ rfilename: 'm-Q4_K_M.gguf', size: Math.round(4 * GIB) }],
        });
      }
      if (url.includes('acme/Stalled-Gguf-Hdr')) {
        if (url.includes('/api/models/')) {
          return makeJsonResponse({
            id: 'acme/Stalled-Gguf-Hdr',
            sha: SHA_A,
            gated: false,
            pipeline_tag: 'text-generation',
            library_name: 'gguf',
            siblings: [{ rfilename: 'm-Q4_K_M.gguf', size: Math.round(4 * GIB), lfs: { size: Math.round(4 * GIB), sha256: 'a'.repeat(64) } }],
          });
        }
        // Stalled 206 GGUF header body after headers!
        const stalled = new ReadableStream<Uint8Array>({
          start(ctrl) { ctrl.enqueue(new Uint8Array([0x47, 0x47, 0x55, 0x46])); },
        });
        return new Response(stalled, { status: 206 });
      }
      return new Response('Not Found', { status: 404 });
    };

    // maxConcurrentInspections = 1: if N1 leaked the slot, Healthy-Next would hang/timeout!
    const svc = new OnDemandAssessmentService({
      cache: new HfRevisionCache({ dataDir: dir }),
      intelligence: new LocalIntelligenceStore({ dataDir: dir }),
      maxConcurrentInspections: 1,
      defaultDeadlineMs: 80,
      inspectDefaults: { fetch: stalledThenHealthyFetch, hubBase: 'https://huggingface.co', timeoutMs: 10_000 },
    });

    const t0 = Date.now();
    const timedOut = await svc.assess('acme/Stalled-Body', HW_4090, { skipGgufHeader: true });
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(timedOut.provenance.cacheStatus).toBe('unavailable');
    expect(timedOut.canRun.headline).toMatch(/timed out/i);

    // Slot must be freed immediately after stalled body abort -> another repo succeeds right away
    const nextOk = await svc.assess('acme/Healthy-Next', HW_4090, { skipGgufHeader: true, deadlineMs: 1_000 });
    expect(nextOk.provenance.cacheStatus).toBe('live');
    expect(svc.activeInspections()).toBe(0);

    // N3: retrying the SAME repo must NOT join an aborted entry and must succeed cleanly
    const retrySame = await svc.assess('acme/Stalled-Body', HW_4090, { skipGgufHeader: true, deadlineMs: 1_000 });
    expect(retrySame.provenance.cacheStatus).toBe('live');
    expect(repoAttempts).toBe(2);

    // N1 on stalled GGUF header body too -> terminates at deadline and frees the single semaphore slot
    const t1 = Date.now();
    const hdrTimeout = await svc.assess('acme/Stalled-Gguf-Hdr', HW_4090, { deadlineMs: 80 });
    expect(Date.now() - t1).toBeLessThan(1_000);
    expect(hdrTimeout.provenance.cacheStatus).toBe('unavailable');
    const afterHdrOk = await svc.assess('acme/Healthy-Next', HW_4090, { skipGgufHeader: true, refresh: true, deadlineMs: 1_000 });
    expect(afterHdrOk.provenance.cacheStatus).toBe('live');
    expect(svc.activeInspections()).toBe(0);
  });

  it('M2 compare ranking: ranks verified-working (this PC) strictly ahead of measured-same-card (another PC)', async () => {
    const dir = makeTempDir();
    const intelDir = path.join(dir, 'local-intelligence');
    fs.mkdirSync(intelDir, { recursive: true });
    fs.writeFileSync(path.join(intelDir, 'rank.intel.json'), JSON.stringify({
      version: 1,
      models: [
        { id: 'local-4090', name: 'Local 7B', kind: 'text', source: { kind: 'huggingface', repo: 'acme/Local-Verified-7B' }, fileSet: [] },
        { id: 'remote-4090', name: 'Remote 7B', kind: 'text', source: { kind: 'huggingface', repo: 'acme/OtherPc-Measured-7B' }, fileSet: [] },
      ],
      benchmarks: [
        {
          id: 'b-local', modelId: 'local-4090', repo: 'acme/Local-Verified-7B', quantization: 'Q4_K_M',
          hardware: { gpu: { name: 'NVIDIA GeForce RTX 4090', vendor: 'nvidia', vramGiB: 24, count: 1 }, os: { family: 'windows' } },
          runtime: { engine: 'llama-cpp', version: 'b5000', backend: 'cuda', execution: 'native', gpuLayers: 99, kvCacheType: 'f16' },
          context: { configuredTokens: 32768, servedTokens: 32768 },
          outcome: { status: 'success', failureKind: 'none', summary: 'Measured on this PC.' },
          workload: { method: 'llama-bench' },
          metrics: { measurements: [{ promptTokens: 512, decodeTokPerSec: 90 }] },
          provenance: { evidenceTier: 'first-party-local', measuredOnThisPc: true, confidence: 'high', sourceName: 'This PC', recordedAt: '2026-11-24', reproducible: true },
        },
        {
          id: 'b-remote', modelId: 'remote-4090', repo: 'acme/OtherPc-Measured-7B', quantization: 'Q4_K_M',
          hardware: { gpu: { name: 'NVIDIA GeForce RTX 4090', vendor: 'nvidia', vramGiB: 24, count: 1 }, os: { family: 'windows' } },
          runtime: { engine: 'llama-cpp', version: 'b5000', backend: 'cuda', execution: 'native', gpuLayers: 99, kvCacheType: 'f16' },
          context: { configuredTokens: 32768, servedTokens: 32768 },
          outcome: { status: 'success', failureKind: 'none', summary: 'Measured on another PC.' },
          workload: { method: 'llama-bench' },
          metrics: { measurements: [{ promptTokens: 512, decodeTokPerSec: 180 }] },
          provenance: { evidenceTier: 'published-benchmark', confidence: 'high', sourceName: 'External Report', sourceUrl: 'https://example.com/reports/4090-run', recordedAt: '2026-11-24', reproducible: true },
        },
      ],
    }));

    const fakeFetch = async (url: string): Promise<Response> => {
      const m = url.match(/\/api\/models\/([^?]+)/);
      if (m) {
        const repoId = decodeURIComponent(m[1]!);
        return makeJsonResponse({
          id: repoId, sha: SHA_A, gated: false, pipeline_tag: 'text-generation', library_name: 'gguf',
          siblings: [{ rfilename: 'm-Q4_K_M.gguf', size: Math.round(4.5 * GIB) }, { rfilename: 'config.json', size: 200 }],
        });
      }
      return makeJsonResponse({ model_type: 'llama', num_hidden_layers: 32, num_attention_heads: 32, num_key_value_heads: 8, hidden_size: 4096, max_position_embeddings: 32768 });
    };
    const svc = new OnDemandAssessmentService({
      cache: new HfRevisionCache({ dataDir: dir }),
      intelligence: new LocalIntelligenceStore({ dataDir: dir }),
      inspectDefaults: { fetch: fakeFetch, hubBase: 'https://huggingface.co' },
    });
    const ranked = await svc.compare(['acme/OtherPc-Measured-7B', 'acme/Local-Verified-7B'], HW_4090, {
      skipGgufHeader: true,
      requestedContextTokens: 32768,
      requestedBackend: 'cuda',
    });
    expect(ranked[0]!.provenance.repo).toBe('acme/Local-Verified-7B');
    expect(ranked[0]!.canRun.verdict).toBe('verified-working');
    expect(ranked[1]!.provenance.repo).toBe('acme/OtherPc-Measured-7B');
    expect(ranked[1]!.canRun.verdict).toBe('measured-same-card');
  });
});
