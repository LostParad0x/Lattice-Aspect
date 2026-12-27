import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { tmpDir } from './helpers.js';
import { LocalCatalog } from '../local/catalog.js';
import { LocalIntelligenceStore } from '../local/intelligence.js';
import { cloudLedgerResult, nebulaLedgerResult, parseShippedLedger, shippedIntelligence } from '../local/intelligence-shipped.js';
import { validateIntelligenceFile } from '../../shared/local-intelligence.js';
import type { HardwareProfile } from '../../shared/local-hardware.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const OWNER_BUILDS = path.join(REPO_ROOT, 'docs', 'local-catalog', 'r9700-owner-builds.catalog.json');
const GIB = 1024 ** 3;

const WORKSTATION_HW: HardwareProfile = {
  at: '2026-11-23T10:00:00Z',
  tookMs: 42,
  platform: 'win32',
  gpus: [
    {
      id: '1002-7551-0',
      name: 'AMD Radeon AI PRO R9700',
      vendor: 'amd',
      vendorId: '1002',
      deviceId: '7551',
      driver: '32.0.32015.7029',
      integrated: { value: false, source: 'vulkaninfo' },
      dedicatedTotalBytes: { value: 31.72 * GIB, source: 'dxgi-registry' },
      dedicatedUsedBytes: { value: 0.01 * GIB, source: 'gpu-counters' },
      dedicatedFreeBytes: { value: 31.71 * GIB, source: 'gpu-counters' },
    },
    {
      id: '10de-2702-0',
      name: 'NVIDIA GeForce RTX 4080 SUPER',
      vendor: 'nvidia',
      vendorId: '10de',
      deviceId: '2702',
      driver: '621.14',
      integrated: { value: false, source: 'vulkaninfo' },
      dedicatedTotalBytes: { value: 15.99 * GIB, source: 'nvidia-smi' },
      dedicatedUsedBytes: { value: 4.2 * GIB, source: 'nvidia-smi' },
      dedicatedFreeBytes: { value: 11.79 * GIB, source: 'nvidia-smi' },
    },
  ],
  left: [],
  memory: { totalBytes: { value: 61.5 * GIB, source: 'node-os' }, freeBytes: { value: 42 * GIB, source: 'node-os' } },
  routes: [
    { name: 'Vulkan', state: 'available', evidence: 'vulkan-1.dll', source: 'system32' },
    { name: 'CUDA', state: 'available', evidence: 'nvcuda.dll', source: 'system32' },
    { name: 'HIP', state: 'available', evidence: 'amdhip64_7.dll', source: 'system32' },
    { name: 'CPU', state: 'available', evidence: 'CPU', source: 'none' },
  ],
  sources: [],
  notes: [],
};

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch { /* OS cleanup */ }
  }
});
const makeDataDir = () => { const d = tmpDir('aos-intel-'); dirs.push(d); return d; };

describe('LocalIntelligenceStore + shipped multi-hardware ledger (M1, M2, M7)', () => {
  it('M1 + M7: validates shippedIntelligence() with zero problems, indexes all HF-backed records by repo, and downgrades homepage-only citations', () => {
    const shipped = shippedIntelligence();
    const validated = validateIntelligenceFile(shipped);
    expect(validated.problems).toEqual([]);
    expect(shipped.models).toHaveLength(39);
    expect(shipped.benchmarks).toHaveLength(184);
    // M1: 183 shipped records carry an HF repo (all except 1 local-only Discussion #16578 baseline) and are indexed in benchmarksForRepo()
    const withRepo = shipped.benchmarks.filter((b) => typeof b.repo === 'string' && b.repo.includes('/'));
    expect(withRepo).toHaveLength(183);
    // M7b: all 12 vague homepage/repo-root records are downgraded to community-unverified/low
    const isHomepageOrRoot = (rawUrl?: string) => {
      if (!rawUrl) return false;
      const u = new URL(rawUrl);
      const segs = u.pathname.split('/').filter(Boolean);
      return segs.length === 0 || (u.hostname.toLowerCase() === 'github.com' && segs.length <= 2);
    };
    const vague = shipped.benchmarks.filter((b) => isHomepageOrRoot(b.provenance.sourceUrl));
    expect(vague).toHaveLength(12);
    expect(vague.every((b) => b.provenance.evidenceTier === 'community-unverified' && b.provenance.confidence === 'low')).toBe(true);

    const data = makeDataDir();
    // M1 belt-and-suspenders: a user ledger record omitting b.repo is still indexed via its model's source.repo
    const intelDir = path.join(data, 'local-intelligence');
    fs.mkdirSync(intelDir, { recursive: true });
    fs.writeFileSync(path.join(intelDir, 'backfill.intel.json'), JSON.stringify({
      version: 1,
      models: [{
        id: 'backfill-model-1',
        name: 'Backfill Test 7B',
        kind: 'text',
        source: { kind: 'huggingface', repo: 'org/Backfill-7B-GGUF' },
        fileSet: [],
      }],
      benchmarks: [{
        id: 'backfill-bench-1',
        modelId: 'backfill-model-1',
        quantization: 'Q4_K_M',
        hardware: { gpu: { name: 'NVIDIA GeForce RTX 4090', vendor: 'nvidia', vramGiB: 24, count: 1 }, os: { family: 'linux' } },
        runtime: { engine: 'llama-cpp', version: 'b5000', backend: 'cuda', execution: 'native' },
        context: { configuredTokens: 8192, servedTokens: 8192 },
        outcome: { status: 'success', failureKind: 'none', summary: 'Backfill test.' },
        workload: { method: 'llama-bench' },
        metrics: { measurements: [{ promptTokens: 512, decodeTokPerSec: 120 }] },
        provenance: { evidenceTier: 'published-benchmark', confidence: 'high', sourceName: 'Test Report', sourceUrl: 'https://example.com/reports/backfill-1', recordedAt: '2026-11-23', reproducible: true },
      }],
    }));

    const store = new LocalIntelligenceStore({ dataDir: data, includeShipped: true });
    const snap = store.read();
    expect(snap.problems).toEqual([]);
    expect(snap.benchmarks).toHaveLength(185 + nebulaLedgerResult().file.benchmarks.length + cloudLedgerResult().file.benchmarks.length);
    expect(store.benchmarksForRepo('org/Backfill-7B-GGUF').map((b) => b.id)).toEqual(['backfill-bench-1']);
    const uniqueRepos = new Set(withRepo.map((b) => b.repo!.toLowerCase()));
    let indexedTotal = 0;
    const own = new Set([...nebulaLedgerResult().file.benchmarks, ...cloudLedgerResult().file.benchmarks].map((b) => b.id));
    for (const r of uniqueRepos) indexedTotal += store.benchmarksForRepo(r).filter((b) => !own.has(b.id)).length;
    expect(indexedTotal).toBe(183);
  });

  it('M2: merges SHIPPED_CATALOG + shippedIntelligence() cleanly and never labels shipped catalog runs as verified-working locally', () => {
    const data = makeDataDir();
    const catDir = path.join(data, 'local-catalog');
    fs.mkdirSync(catDir, { recursive: true });
    fs.copyFileSync(OWNER_BUILDS, path.join(catDir, 'r9700-owner-builds.catalog.json'));

    const catalog = new LocalCatalog({ dataDir: data });
    expect(catalog.read().problems).toEqual([]);

    const store = new LocalIntelligenceStore({ dataDir: data, includeShipped: true, catalog: () => catalog.read().catalog });
    const snap = store.read();
    expect(snap.problems).toEqual([]);
    expect(snap.models.length).toBeGreaterThanOrEqual(39);
    expect(snap.benchmarks.length).toBeGreaterThanOrEqual(184);

    // 1. Fastest general model >= 128K GPU-resident on R9700 (shipped catalog run -> benchmark-available, NOT verified-working locally)
    const fastestR9700 = store.rankForAgent(WORKSTATION_HW, { gpuId: '7551', capability: 'general', minContextTokens: 131072, gpuResidentOnly: true, sortBy: 'decode' });
    expect(fastestR9700.results.length).toBeGreaterThan(0);
    expect(fastestR9700.results.every((r) => r.status !== 'verified-working')).toBe(true);

    // 2. Multi-hardware benchmarks appear in All Hardware / Community, never impersonate another GPU
    expect(store.query(WORKSTATION_HW, { view: 'all-hardware', gpuQuery: 'Arc Pro B70' }).length).toBeGreaterThanOrEqual(1);
    expect(store.query(WORKSTATION_HW, { view: 'all-hardware', gpuQuery: 'RTX 5090' }).length).toBeGreaterThanOrEqual(2);
    expect(store.query(WORKSTATION_HW, { view: 'all-hardware', gpuQuery: 'Strix Halo' }).length).toBeGreaterThanOrEqual(4);
    expect(store.query(WORKSTATION_HW, { view: 'all-hardware', gpuQuery: 'M4 Max' }).length).toBeGreaterThanOrEqual(1);
    expect(store.query(WORKSTATION_HW, { view: 'all-hardware', gpuQuery: '7900 XTX' }).length).toBeGreaterThanOrEqual(2);
    expect(store.query(WORKSTATION_HW, { view: 'all-hardware', gpuQuery: 'Arc B580' }).length).toBeGreaterThanOrEqual(1);
  });

  it('ships the R9700 benchmark (2026-12-23): every record is valid, names no computer, and never reads as measured on this PC', () => {
    const { file, problems } = nebulaLedgerResult();
    expect(problems).toEqual([]);
    expect(file.models).toHaveLength(113);
    expect(file.benchmarks.length).toBeGreaterThan(300);
    expect(file.models.every((m) => m.source.kind === 'huggingface' && m.source.revision && m.fileSet.length && m.fileSet.every((f) => f.sha256))).toBe(true);
    expect(file.benchmarks.every((b) => b.provenance.measuredOnThisPc === false && b.hardware.gpu.deviceId === '7551')).toBe(true);
    expect(JSON.stringify(file)).not.toMatch(/my-workstation|\/home\/|Xeon|cachyos|192\.168/i);
    const ids = new Set(file.models.map((m) => m.id));
    expect(file.benchmarks.every((b) => ids.has(b.modelId))).toBe(true);

    const store = new LocalIntelligenceStore({ dataDir: makeDataDir(), includeShipped: true });
    expect(store.read().problems).toEqual([]);
    const ranked = store.rankForAgent(WORKSTATION_HW, { gpuId: '7551', capability: 'general', minContextTokens: 131072, gpuResidentOnly: true, sortBy: 'decode' });
    expect(ranked.results.every((r) => r.status !== 'verified-working')).toBe(true);
    expect(store.benchmarksForRepo('unsloth/Qwen3.5-9B-GGUF').some((b) => b.context.configuredTokens === 262144)).toBe(true);
  });

  it('ships the cloud benchmark (2026-12-23): every record is valid, sits on one of two cards, and never reads as measured on this PC', () => {
    const { file, problems } = cloudLedgerResult();
    expect(problems).toEqual([]);
    expect(file.models.length).toBeGreaterThan(500);
    expect(file.benchmarks.length).toBeGreaterThan(800);
    expect(file.models.every((m) => m.source.kind === 'huggingface' && m.source.revision && m.fileSet.every((f) => f.sha256))).toBe(true);
    expect(file.benchmarks.every((b) => b.provenance.measuredOnThisPc === false && b.runtime.concurrentRequests === undefined && ['2bb5', '20b2'].includes(b.hardware.gpu.deviceId!))).toBe(true);
    // a window past what the model was made for is no evidence that it works there
    const native = new Map(file.models.map((m) => [m.id, m.nativeContextTokens]));
    expect(file.benchmarks.filter((b) => b.context.configuredTokens > (native.get(b.modelId) ?? Infinity))).toEqual([]);
    expect(file.benchmarks.every((b) => native.has(b.modelId))).toBe(true);
    // the lab called every model it did not know "qwen3"; what a model is comes from Hugging Face
    expect(file.models.filter((m) => /nemotron/i.test(m.name) && m.architecture === 'qwen3')).toEqual([]);
    // what a server set aside for many users is not what the model needs
    expect(file.benchmarks.filter((b) => b.runtime.engine !== 'llama-cpp' && b.metrics.peakVramGiB !== undefined && !b.fileName)).toEqual([]);
    expect(JSON.stringify(file)).not.toMatch(/session_|colab|[A-Z]:[\\/]/i);
    const ids = new Set(nebulaLedgerResult().file.models.map((m) => m.id));
    expect(file.models.filter((m) => ids.has(m.id))).toEqual([]);
  });

  it('handles malformed and oversized user intelligence files safely without throwing', () => {
    const data = makeDataDir();
    const intelDir = path.join(data, 'local-intelligence');
    fs.mkdirSync(intelDir, { recursive: true });
    fs.writeFileSync(path.join(intelDir, 'broken.intel.json'), '{ not valid json');
    fs.writeFileSync(path.join(intelDir, 'huge.intel.json'), 'x'.repeat(2 * 1024 * 1024 + 32));

    const store = new LocalIntelligenceStore({ dataDir: data });
    const snap = store.read();
    expect(snap.models).toEqual([]);
    expect(snap.benchmarks).toEqual([]);
    expect(snap.problems).toHaveLength(2);
    expect(snap.problems[0]).toMatch(/not valid JSON/);
    expect(snap.problems[1]).toMatch(/larger than 2 MiB/);
  });

  it('N6: parseShippedLedger never throws on corrupt JSON or invalid records and reports problems cleanly', () => {
    const badJson = parseShippedLedger('{ broken');
    expect(badJson.file.models).toEqual([]);
    expect(badJson.problems[0]).toMatch(/not valid JSON/i);

    const badVersion = parseShippedLedger(JSON.stringify({ version: 99, models: [], benchmarks: [] }));
    expect(badVersion.file.models).toEqual([]);
    expect(badVersion.problems.length).toBeGreaterThan(0);
  });
});
