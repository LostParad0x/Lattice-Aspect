import { describe, expect, it } from 'vitest';
import type { HardwareProfile } from './local-hardware.js';
import {
  compareModelsForHardware,
  detectConflicts,
  evaluateCompatibility,
  mergeIntelligence,
  queryCompatibilityTable,
  rankModelsForAgent,
  recordsFromCatalog,
  sanitizeForCommunity,
  validateIntelligenceFile,
  type BenchmarkRecord,
  type IntelModel,
} from './local-intelligence.js';
import type { CatalogView } from './local-catalog.js';

const GIB = 1024 ** 3;

const R9700_AND_4080S: HardwareProfile = {
  at: '2026-11-23T10:00:00Z',
  tookMs: 50,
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
      dedicatedUsedBytes: { value: 0.1 * GIB, source: 'gpu-counters' },
      dedicatedFreeBytes: { value: 31.62 * GIB, source: 'gpu-counters' },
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
  memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 40 * GIB, source: 'node-os' } },
  routes: [
    { name: 'Vulkan', state: 'available', evidence: 'vulkan-1.dll', source: 'system32' },
    { name: 'CUDA', state: 'available', evidence: 'nvcuda.dll', source: 'system32' },
    { name: 'HIP', state: 'available', evidence: 'amdhip64_7.dll', source: 'system32' },
    { name: 'CPU', state: 'available', evidence: 'CPU', source: 'none' },
  ],
  sources: [],
  notes: [],
};

const MODEL_EST: IntelModel = {
  id: 'qwen38-27b-ud-iq4xs',
  name: 'Qwen3.8 27B (UD-IQ4_XS)',
  family: 'Qwen3.8',
  kind: 'multimodal',
  source: { kind: 'huggingface', repo: 'unsloth/Qwen3.8-27B-GGUF', revision: 'a'.repeat(40) },
  totalParameters: 27_300_000_000,
  isMoe: false,
  architecture: 'qwen35',
  attentionType: 'hybrid-linear',
  fullAttentionInterval: 4,
  arch: { layers: 64, kvHeads: 1, keyLength: 256, valueLength: 256 },
  capabilities: ['general', 'coding', 'reasoning'],
  nativeContextTokens: 262144,
  quantization: 'UD-IQ4_XS',
  downloadBytes: Math.round(13.4 * GIB),
  fileSet: [{ path: 'Qwen3.8-27B-UD-IQ4_XS.gguf', role: 'model', bytes: Math.round(13.4 * GIB), sha256: 'b'.repeat(64) }],
};

const MODEL_BF16: IntelModel = {
  ...MODEL_EST,
  id: 'qwen38-27b-bf16',
  name: 'Qwen3.8 27B (BF16)',
  quantization: 'BF16',
  downloadBytes: Math.round(50.9 * GIB),
  fileSet: [{ path: 'Qwen3.8-27B-BF16.gguf', role: 'model', bytes: Math.round(50.9 * GIB) }],
};

const MODEL_MOE: IntelModel = {
  id: 'qwen36-35b-a3b-ud-q5km',
  name: 'Qwen3.6 35B A3B (UD-Q5_K_M)',
  family: 'Qwen3.6',
  kind: 'multimodal',
  source: { kind: 'huggingface', repo: 'unsloth/Qwen3.6-35B-A3B-GGUF', revision: 'c'.repeat(40) },
  totalParameters: 35_000_000_000,
  activeParameters: 3_000_000_000,
  isMoe: true,
  capabilities: ['general', 'coding', 'reasoning'],
  nativeContextTokens: 262144,
  quantization: 'UD-Q5_K_M',
  downloadBytes: Math.round(24.6 * GIB),
  fileSet: [{ path: 'Qwen3.6-35B-A3B-UD-Q5_K_M.gguf', role: 'model', bytes: Math.round(24.6 * GIB), sha256: 'd'.repeat(64) }],
};

const REC_LOCAL_OK: BenchmarkRecord = {
  id: 'rec-local-35b-262k',
  modelId: MODEL_MOE.id,
  repo: 'unsloth/Qwen3.6-35B-A3B-GGUF',
  revision: 'c'.repeat(40),
  quantization: 'UD-Q5_K_M',
  hardware: {
    gpu: { name: 'AMD Radeon AI PRO R9700', vendor: 'amd', deviceId: '7551', vramGiB: 32, count: 1 },
    cpu: { name: 'AMD Ryzen 9 9950X3D', cores: 16, threads: 32 },
    systemRamGiB: 64,
    os: { family: 'windows', version: 'Windows 11 Pro 26H2' },
    driverVersion: 'Adrenalin 26.10.1',
  },
  runtime: { engine: 'llama-cpp', version: 'build 12395', backend: 'vulkan', execution: 'native', gpuLayers: 999, kvCacheType: 'f16' },
  context: { configuredTokens: 262144, servedTokens: 262144, nativeMaxTokens: 262144 },
  outcome: { status: 'success', failureKind: 'none', summary: 'Verified at 262K', toolCallVerified: true },
  workload: { method: 'server-chat-completions', repetitions: 1 },
  metrics: { peakVramGiB: 30.1, vramScope: 'model-only', measurements: [{ promptTokens: 9558, prefillTokPerSec: 4399.2, decodeTokPerSec: 118.6 }] },
  provenance: { evidenceTier: 'first-party-local', measuredOnThisPc: true, confidence: 'high', sourceName: 'Local test', sourceReport: 'C:\\private\\report.txt', recordedAt: '2026-11-22', reproducible: true, notes: ['private note'] },
};

const REC_PUBLISHED_ROCM: BenchmarkRecord = {
  id: 'rec-pub-35b-rocm',
  modelId: MODEL_MOE.id,
  repo: 'unsloth/Qwen3.6-35B-A3B-GGUF',
  quantization: 'UD-Q5_K_M',
  hardware: {
    gpu: { name: 'AMD Radeon AI PRO R9700', vendor: 'amd', deviceId: '7551', vramGiB: 32, count: 1 },
    os: { family: 'linux', version: 'Ubuntu 26.04' },
  },
  runtime: { engine: 'llama-cpp', version: 'commit d77599234e', backend: 'rocm', execution: 'native', gpuLayers: 99, kvCacheType: 'q8_0' },
  context: { configuredTokens: 32768, servedTokens: 32768 },
  outcome: { status: 'success', failureKind: 'none', summary: 'Published Linux ROCm run' },
  workload: { method: 'llama-bench', repetitions: 3, outputTokens: 128 },
  metrics: { measurements: [{ promptTokens: 0, decodeTokPerSec: 77.25 }, { promptTokens: 32768, prefillTokPerSec: 1636.86 }] },
  provenance: { evidenceTier: 'published-benchmark', confidence: 'high', sourceName: 'Example R9700 Benchmarks', sourceUrl: 'https://example.com/r9700-rocm', recordedAt: '2026-05-01', reproducible: true },
};

const REC_OTHER_GPU: BenchmarkRecord = {
  id: 'rec-other-b70',
  modelId: MODEL_EST.id,
  quantization: 'UD-IQ4_XS',
  hardware: {
    gpu: { name: 'Intel Arc Pro B70', vendor: 'intel', vramGiB: 32, count: 1 },
    os: { family: 'linux' },
  },
  runtime: { engine: 'llama-cpp', version: 'commit ec6f7a6a5c', backend: 'sycl', execution: 'native' },
  context: { configuredTokens: 131072, servedTokens: 131072 },
  outcome: { status: 'success', failureKind: 'none', summary: 'Ran on Arc B70' },
  workload: { method: 'llama-bench' },
  metrics: { measurements: [{ promptTokens: 0, decodeTokPerSec: 60.2 }] },
  provenance: { evidenceTier: 'published-benchmark', confidence: 'high', sourceName: 'Example Arc B70', sourceUrl: 'https://example.com/b70', recordedAt: '2026-04-21', reproducible: true },
};

describe('validateIntelligenceFile', () => {
  it('accepts valid files and rejects external benchmarks without an https sourceUrl', () => {
    const badExternal = { ...REC_PUBLISHED_ROCM, id: 'bad-no-url', provenance: { ...REC_PUBLISHED_ROCM.provenance, sourceUrl: undefined } };
    const httpUrl = { ...REC_PUBLISHED_ROCM, id: 'bad-http', provenance: { ...REC_PUBLISHED_ROCM.provenance, sourceUrl: 'http://example.com/insecure' } };
    const res = validateIntelligenceFile({ version: 1, models: [MODEL_MOE], benchmarks: [REC_LOCAL_OK, badExternal, httpUrl] });
    expect(res.file.models).toHaveLength(1);
    expect(res.file.benchmarks.map((b) => b.id)).toEqual([REC_LOCAL_OK.id]);
    expect(res.problems).toHaveLength(2);
    expect(res.problems[0]).toMatch(/sourceUrl is required/);
    expect(res.problems[1]).toMatch(/https:\/\//);
  });

  it('rejects unsupported schema versions without throwing', () => {
    const res = validateIntelligenceFile({ version: 99, models: [], benchmarks: [] });
    expect(res.file.models).toEqual([]);
    expect(res.problems[0]).toMatch(/Unsupported intelligence schema version/);
  });

  it('M1 + M7b: backfills missing benchmark repo from model.source.repo and rejects homepage-only / bare repo-root sourceUrls on verified tiers', () => {
    const noRepo: BenchmarkRecord = { ...REC_PUBLISHED_ROCM, id: 'rec-backfill', repo: undefined };
    const homepageOnly: BenchmarkRecord = {
      ...REC_PUBLISHED_ROCM,
      id: 'rec-homepage',
      provenance: { ...REC_PUBLISHED_ROCM.provenance, sourceUrl: 'https://llm-tracker.info/' },
    };
    const bareRepoRoot: BenchmarkRecord = {
      ...REC_PUBLISHED_ROCM,
      id: 'rec-bare-root',
      provenance: { ...REC_PUBLISHED_ROCM.provenance, sourceUrl: 'https://github.com/kyuz0/amd-strix-halo-toolboxes' },
    };
    const downgradedUnverified: BenchmarkRecord = {
      ...REC_PUBLISHED_ROCM,
      id: 'rec-downgraded',
      provenance: { ...REC_PUBLISHED_ROCM.provenance, evidenceTier: 'community-unverified', confidence: 'low', sourceUrl: 'https://llm-tracker.info/' },
    };
    const res = validateIntelligenceFile({ version: 1, models: [MODEL_MOE], benchmarks: [noRepo, homepageOnly, bareRepoRoot, downgradedUnverified] });
    expect(res.file.benchmarks.map((b) => b.id)).toEqual(['rec-backfill', 'rec-downgraded']);
    expect(res.file.benchmarks[0]!.repo).toBe(MODEL_MOE.source.kind === 'huggingface' ? MODEL_MOE.source.repo : undefined);
    expect(res.problems).toHaveLength(2);
    expect(res.problems[0]).toMatch(/homepage or repository root/i);
    expect(res.problems[1]).toMatch(/homepage or repository root/i);
  });
});

describe('M2: local verification requires measuredOnThisPc and catalog projection never invents OS or VRAM', () => {
  it('never labels unmarked first-party-local records or shipped catalog projections as verified-working, and leaves unknown OS/VRAM honest', () => {
    const unmarked: BenchmarkRecord = {
      ...REC_LOCAL_OK,
      id: 'rec-unmarked',
      provenance: { ...REC_LOCAL_OK.provenance, measuredOnThisPc: undefined },
    };
    const ev = evaluateCompatibility({ model: MODEL_MOE, contextTokens: 262144, gpuId: '7551' }, R9700_AND_4080S, [unmarked]);
    expect(ev.status).toBe('benchmark-available');
    expect(ev.headline).toMatch(/same card elsewhere/i);

    const view: CatalogView = {
      models: [{
        origin: 'shipped',
        from: 'shipped',
        id: 'cat-model-1',
        name: 'Catalog Model',
        family: 'Test',
        source: { kind: 'huggingface', repo: 'org/cat-model', revision: 'a'.repeat(40) },
        files: [{ path: 'cat-Q4_K_M.gguf', role: 'model', bytes: 4 * GIB }],
        kind: 'text',
        quantization: 'Q4_K_M',
        contextTokens: 32768,
      }],
      engines: [{
        origin: 'shipped',
        from: 'shipped',
        id: 'llama-vk',
        name: 'llama.cpp Vulkan',
        kind: 'llama-cpp',
        homepage: 'https://example.com/llama',
      }],
      profiles: [{
        origin: 'shipped',
        from: 'shipped',
        id: 'cat-prof-1',
        name: 'Catalog Profile',
        engine: 'llama-vk',
        model: 'cat-model-1',
        settings: { contextTokens: 32768 },
        measured: [{
          on: 'Some Custom Accelerator',
          by: 'catalog',
          build: 'b5000',
          servedWindow: 32768,
          speeds: [{ promptTokens: 512, decodeTokPerSec: 55.2 }],
          at: '2026-11-23',
        }],
      }],
    };
    const projected = recordsFromCatalog(view);
    expect(projected.benchmarks).toHaveLength(1);
    const b = projected.benchmarks[0]!;
    expect(b.provenance.evidenceTier).toBe('published-benchmark');
    expect(b.provenance.measuredOnThisPc).toBe(false);
    expect(b.hardware.os.family).toBe('unknown');
    expect(b.hardware.gpu.vramGiB).toBe(0);
  });
});

describe('evaluateCompatibility — all 7 statuses and epistemic invariants', () => {
  it('classifies exact local measurement as verified-working', () => {
    const ev = evaluateCompatibility({ model: MODEL_MOE, contextTokens: 262144, gpuId: '7551' }, R9700_AND_4080S, [REC_LOCAL_OK, REC_PUBLISHED_ROCM]);
    expect(ev.status).toBe('verified-working');
    expect(ev.evidenceTier).toBe('first-party-local');
    expect(ev.performance.decodeTokPerSec).toBe(118.6);
    expect(ev.performance.tokPerSecPerGiB).toBeCloseTo(118.6 / 30.1, 1);
    // Disagreement between Vulkan (118.6) and ROCm (77.25) is preserved, not averaged!
    expect(ev.conflicts).toHaveLength(1);
    expect(ev.conflicts[0]!.differingAxes).toEqual(expect.arrayContaining(['backend', 'OS', 'KV cache type']));
  });

  it('classifies matching external benchmark as benchmark-available when no local test covers it', () => {
    const ev = evaluateCompatibility({ model: MODEL_MOE, contextTokens: 32768, gpuId: '7551', backend: 'rocm' }, R9700_AND_4080S, [REC_PUBLISHED_ROCM]);
    expect(ev.status).toBe('benchmark-available');
    expect(ev.evidenceTier).toBe('published-benchmark');
    expect(ev.performance.decodeTokPerSec).toBe(77.25);
  });

  it('classifies boot-only local verification without throughput metrics as reported-working', () => {
    const bootOnly: BenchmarkRecord = { ...REC_LOCAL_OK, id: 'boot-only', metrics: { loadSeconds: 265, peakVramGiB: 30.45, measurements: [] } };
    const ev = evaluateCompatibility({ model: MODEL_MOE, contextTokens: 262144, gpuId: '7551' }, R9700_AND_4080S, [bootOnly]);
    expect(ev.status).toBe('reported-working');
    expect(ev.performance.decodeTokPerSec).toBeNull();
  });

  it('classifies analytical single-card fit as estimated-compatible with unknown speed and never uses other-GPU benchmarks as local speed', () => {
    const ev = evaluateCompatibility({ model: MODEL_EST, contextTokens: 131072, gpuId: '7551' }, R9700_AND_4080S, [REC_OTHER_GPU]);
    expect(ev.status).toBe('estimated-compatible');
    expect(ev.evidenceTier).toBe('analytical-estimate');
    expect(ev.performance.decodeTokPerSec).toBeNull();
    expect(ev.matchingRecords).toHaveLength(0);
    expect(ev.otherHardwareRecords.map((r) => r.id)).toEqual([REC_OTHER_GPU.id]);
  });

  it('never extrapolates an 8K benchmark to 131K', () => {
    const short8k: BenchmarkRecord = { ...REC_LOCAL_OK, id: 'short-8k', modelId: MODEL_EST.id, hardware: { ...REC_LOCAL_OK.hardware, gpu: { name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia', deviceId: '2702', vramGiB: 16, count: 1 } }, context: { configuredTokens: 8192, servedTokens: 8192 }, metrics: { peakVramGiB: 10.8, measurements: [{ promptTokens: 1615, decodeTokPerSec: 176.2 }] } };
    const ev = evaluateCompatibility({ model: MODEL_EST, contextTokens: 131072, gpuId: '2702' }, R9700_AND_4080S, [short8k]);
    expect(ev.status).not.toBe('verified-working');
    expect(ev.status).not.toBe('benchmark-available');
    expect(ev.performance.decodeTokPerSec).toBeNull();
    expect(ev.performance.contextMismatchNote).toMatch(/8,192 tokens.*NOT extrapolated/);
  });

  it('classifies oversized BF16 model as cpu-offload-required without silently pooling heterogeneous dual GPUs', () => {
    // 50.9 GiB > 31.62 GiB R9700 alone AND > 43.4 GiB combined; fits in 31.62 VRAM + 38 usable RAM
    const ev = evaluateCompatibility({ model: MODEL_BF16, contextTokens: 32768, gpuId: '7551' }, R9700_AND_4080S, []);
    expect(ev.status).toBe('cpu-offload-required');
    expect(ev.alternatives.length).toBeGreaterThan(0);
  });

  it('classifies context beyond native limit or vendor-mismatched backend as incompatible', () => {
    const overCtx = evaluateCompatibility({ model: { ...MODEL_MOE, nativeContextTokens: 131072 }, contextTokens: 262144, gpuId: '7551' }, R9700_AND_4080S, []);
    expect(overCtx.status).toBe('incompatible');
    expect(overCtx.alternatives[0]?.suggestedContextTokens).toBe(131072);

    const cudaOnAmd = evaluateCompatibility({ model: MODEL_MOE, contextTokens: 32768, gpuId: '7551', backend: 'cuda' }, R9700_AND_4080S, []);
    expect(cudaOnAmd.status).toBe('incompatible');
    expect(cudaOnAmd.headline).toMatch(/requires an NVIDIA GPU/);
  });

  it('distinguishes missing runtime prerequisite from hardware incompatibility', () => {
    const prereqFail: BenchmarkRecord = {
      ...REC_LOCAL_OK,
      id: 'rocm-hipblas-missing',
      runtime: { engine: 'llama-cpp', version: 'b12626', backend: 'rocm', execution: 'native' },
      outcome: { status: 'runtime-failure', failureKind: 'missing-prerequisite', summary: 'hipblas.dll missing (AMD HIP SDK not installed).' },
      metrics: { measurements: [] },
    };
    const ev = evaluateCompatibility({ model: MODEL_MOE, contextTokens: 32768, gpuId: '7551', backend: 'rocm' }, R9700_AND_4080S, [prereqFail]);
    expect(ev.status).toBe('unknown');
    expect(ev.startupIssue?.failureKind).toBe('missing-prerequisite');
    expect(ev.headline).toMatch(/not a hardware incompatibility/);
  });

  it('returns unknown when hardware has not been read', () => {
    const ev = evaluateCompatibility({ model: MODEL_EST, contextTokens: 131072 }, null, []);
    expect(ev.status).toBe('unknown');
  });
});

describe('table queries, agent helpers, conflicts, and community privacy sanitizer', () => {
  it('supports all four views, filtering, sorting, and agent queries', () => {
    const store = mergeIntelligence([{ models: [MODEL_MOE, MODEL_EST, MODEL_BF16], benchmarks: [REC_LOCAL_OK, REC_PUBLISHED_ROCM, REC_OTHER_GPU] }]);
    const myHw = queryCompatibilityTable(store, R9700_AND_4080S, { view: 'my-hardware', gpuId: '7551', minContextTokens: 131072, sortBy: 'decode', sortDir: 'desc' });
    expect(myHw[0]!.modelId).toBe(MODEL_MOE.id);
    expect(myHw[0]!.status).toBe('verified-working');

    const myBench = queryCompatibilityTable(store, R9700_AND_4080S, { view: 'my-benchmarks' });
    expect(myBench.map((r) => r.rowId)).toEqual([REC_LOCAL_OK.id]);
    // the same run made on another computer is a benchmark, not this PC's
    const away = mergeIntelligence([{ models: [MODEL_MOE], benchmarks: [{ ...REC_LOCAL_OK, provenance: { ...REC_LOCAL_OK.provenance, measuredOnThisPc: false } }] }]);
    expect(queryCompatibilityTable(away, R9700_AND_4080S, { view: 'my-benchmarks' })).toEqual([]);
    expect(queryCompatibilityTable(away, R9700_AND_4080S, { view: 'all-hardware' }).map((r) => r.status)).toEqual(['benchmark-available']);

    const comm = queryCompatibilityTable(store, R9700_AND_4080S, { view: 'community' });
    expect(comm.map((r) => r.rowId)).toEqual(expect.arrayContaining([REC_PUBLISHED_ROCM.id, REC_OTHER_GPU.id]));

    const agentPick = rankModelsForAgent(store, R9700_AND_4080S, { gpuId: '7551', capability: 'coding', minContextTokens: 131072, gpuResidentOnly: true });
    expect(agentPick.results.map((r) => r.modelId)).toEqual([MODEL_MOE.id, MODEL_EST.id]);
    expect(agentPick.results.some((r) => r.modelId === MODEL_BF16.id)).toBe(false);

    const compared = compareModelsForHardware(store, R9700_AND_4080S, [MODEL_MOE.id, MODEL_EST.id], { gpuId: '7551', contextTokens: 131072 });
    expect(compared).toHaveLength(2);
    expect(compared[0]!.status).toBe('verified-working');
    expect(compared[1]!.status).toBe('estimated-compatible');
  });

  it('detectConflicts reports divergence without averaging', () => {
    const conflicts = detectConflicts([REC_LOCAL_OK, REC_PUBLISHED_ROCM]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]!.kind).toBe('throughput-divergence');
    expect(conflicts[0]!.summary).toContain('77.3');
    expect(conflicts[0]!.summary).toContain('118.6');
  });

  it('sanitizeForCommunity strips private paths/notes/CPU/driver and refuses unpinned local models', () => {
    const ok = sanitizeForCommunity(REC_LOCAL_OK, MODEL_MOE);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.submission.model.repo).toBe('unsloth/Qwen3.6-35B-A3B-GGUF');
      expect(ok.submission.model.sha256).toBe('d'.repeat(64));
      expect(ok.submission.privacyStripped).toEqual(expect.arrayContaining(['provenance.sourceReport', 'provenance.notes', 'hardware.cpu', 'hardware.driverVersion']));
      expect(JSON.stringify(ok.submission)).not.toContain('C:\\private');
      expect(JSON.stringify(ok.submission)).not.toContain('private note');
    }

    const privateLocal: BenchmarkRecord = { ...REC_LOCAL_OK, repo: undefined, revision: undefined };
    const refused = sanitizeForCommunity(privateLocal, { ...MODEL_MOE, source: { kind: 'local', from: 'private weights' } });
    expect(refused.ok).toBe(false);
  });
});
