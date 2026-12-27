import { describe, expect, it } from 'vitest';
import type { CatalogView } from './local-catalog.js';
import { fitCards, type HardwareProfile } from './local-hardware.js';
import { analyzeHuggingFaceRepo, type HfRepoInspection } from './local-hf-analyzer.js';
import { openView, type HubHeader } from './local-hub-search.js';
import type { HubListing } from './local-hub.js';
import { evaluateCompatibility, recordsFromCatalog, type BenchmarkRecord, type IntelModel } from './local-intelligence.js';
import type { LibraryModel } from './local-models.js';
import { windowChoices, windowLadder } from './local-setup.js';
import { buildUnavailableAssessment, buildUserModelAssessment } from './local-assessment.js';

type GgufFacts = NonNullable<HfRepoInspection['ggufHeader']>;

const GIB = 1024 ** 3;

function makeGguf(overrides: Partial<GgufFacts> & { architecture: string }): GgufFacts {
  return {
    version: 3,
    name: 'TestModel',
    sizeLabel: null,
    parameters: null,
    quantization: null,
    quantSource: null,
    contextLength: null,
    layers: null,
    kvHeads: null,
    keyLength: null,
    valueLength: null,
    tensorCount: 0,
    headerBytes: 1024,
    splitCount: null,
    kind: 'model',
    notes: [],
    ...overrides,
  };
}

function makeHw(opts: {
  platform?: 'win32' | 'linux' | 'darwin';
  ramGiB?: number;
  gpus: Array<{ id: string; name: string; vendor: 'nvidia' | 'amd' | 'intel' | 'other'; vramGiB: number; freeGiB?: number; integrated?: boolean }>;
}): HardwareProfile {
  const ram = (opts.ramGiB ?? 64) * GIB;
  return {
    at: '2026-11-23T00:00:00Z',
    tookMs: 5,
    platform: opts.platform ?? 'win32',
    left: [],
    routes: [],
    sources: [],
    memory: { totalBytes: { value: ram, source: 'node-os' }, freeBytes: { value: Math.round(ram * 0.85), source: 'node-os' } },
    gpus: opts.gpus.map((g) => ({
      id: g.id,
      name: g.name,
      vendor: g.vendor,
      vendorId: null,
      deviceId: null,
      driver: null,
      integrated: { value: g.integrated ?? false, source: 'cim' },
      dedicatedTotalBytes: { value: g.vramGiB * GIB, source: 'cim' },
      dedicatedFreeBytes: { value: (g.freeGiB ?? g.vramGiB) * GIB, source: 'gpu-counters' },
      dedicatedUsedBytes: { value: Math.max(0, g.vramGiB - (g.freeGiB ?? g.vramGiB)) * GIB, source: 'gpu-counters' },
    })),
    notes: [],
  };
}

describe('User-facing hardware assessment & Phase A accuracy invariants', () => {
  it('distinguishes unfamiliar architecture from unsupported runtime (unfamiliar != unsupported)', () => {
    const hw = makeHw({ gpus: [{ id: 'gpu0', name: 'NVIDIA GeForce RTX 4090', vendor: 'nvidia', vramGiB: 24, freeGiB: 22.5 }] });
    const insp: HfRepoInspection = {
      repo: 'research-lab/NovelArch-7B-GGUF',
      sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      pipelineTag: 'text-generation',
      libraryName: 'gguf',
      siblings: [{ path: 'NovelArch-7B-Q4_K_M.gguf', bytes: Math.round(4.6 * GIB) }],
      ggufHeader: makeGguf({
        kind: 'model',
        architecture: 'novel_experimental_transformer_v9',
        layers: 32,
        kvHeads: 8,
        keyLength: 128,
        valueLength: 128,
        contextLength: 32768,
        parameters: 7_200_000_000,
      }),
    };
    const res = buildUserModelAssessment(insp, hw, [], { requestedOptions: { requestedContextTokens: 32768 } });
    expect(res.canRun.verdict).toBe('compatible-with-changes');
    expect(res.canRun.verdict).not.toBe('unsupported-runtime');
    expect(res.canRun.isUnfamiliarArchitecture).toBe(true);
    expect(res.canRun.failureCategory).toBe('unknown-architecture');
    expect(res.provenance.archKnowledgeTier).toBe('unknown-experimental');
    expect(res.howWell.tier).toBe('unknown');
    expect(res.howWell.exactMeasured).toBeNull();
  });

  it('produces concrete configuration options (KV q8_0, lower context, smaller quant) near VRAM limits', () => {
    const hw = makeHw({ gpus: [{ id: 'gpu0', name: 'NVIDIA GeForce RTX 4070', vendor: 'nvidia', vramGiB: 12, freeGiB: 11.2 }] });
    const insp: HfRepoInspection = {
      repo: 'someone/Dense-14B-GGUF',
      sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      pipelineTag: 'text-generation',
      libraryName: 'gguf',
      siblings: [
        { path: 'Dense-14B-Q8_0.gguf', bytes: Math.round(14.5 * GIB) },
        { path: 'Dense-14B-Q4_K_M.gguf', bytes: Math.round(8.4 * GIB) },
      ],
      ggufHeader: makeGguf({
        kind: 'model',
        architecture: 'qwen2',
        layers: 48,
        kvHeads: 8,
        keyLength: 128,
        valueLength: 128,
        contextLength: 131072,
        parameters: 14_700_000_000,
      }),
    };
    // At 32K f16 KV with Q4_K_M: 8.4 + 6.0 KV + 1.0 margin = 15.4 GiB > 11.2 GiB -> suggests q4_0/q8_0 KV or lower context
    const res = buildUserModelAssessment(insp, hw, [], {
      requestedOptions: { requestedQuantization: 'Q4_K_M', requestedContextTokens: 32768, kvCacheType: 'f16' },
    });
    expect(res.canRun.verdict).toBe('compatible-with-changes');
    expect(res.howToRun.configurationOptions.some((o) => o.kind === 'lower-context' && o.suggestedContextTokens === 8192)).toBe(true);
    expect(res.howToRun.configurationOptions.some((o) => o.kind === 'kv-quantization')).toBe(true);
  });

  it('never double-counts unified memory as CPU offload on Strix Halo / Apple Silicon and models ROCm vs Vulkan + uBatch headroom', () => {
    const strixHalo = makeHw({
      platform: 'linux',
      ramGiB: 128,
      gpus: [{ id: 'gpu0', name: 'AMD Radeon 8060S (Ryzen AI Max+ 395 Strix Halo)', vendor: 'amd', vramGiB: 112, freeGiB: 112, integrated: true }],
    });
    const hugeInsp: HfRepoInspection = {
      repo: 'someone/Huge-240B-GGUF',
      sha: 'cccccccccccccccccccccccccccccccccccccccc',
      pipelineTag: 'text-generation',
      libraryName: 'gguf',
      siblings: [{ path: 'Huge-240B-Q4_K_M.gguf', bytes: Math.round(140 * GIB) }],
      ggufHeader: makeGguf({ kind: 'model', architecture: 'llama', layers: 80, kvHeads: 8, keyLength: 128, valueLength: 128, contextLength: 32768, parameters: 240_000_000_000 }),
    };
    const hugeRes = buildUserModelAssessment(hugeInsp, strixHalo, [], { requestedOptions: { requestedContextTokens: 32768, requestedBackend: 'vulkan' } });
    // Must be insufficient-resources (exceeds-resources), NEVER cpu-offload on UMA!
    expect(hugeRes.howToRun.expectedMemory.unifiedMemory).toBe(true);
    expect(hugeRes.provenance.rawAssessment?.hardwareFit.status).toBe('exceeds-resources');
    expect(hugeRes.canRun.verdict).toBe('insufficient-resources');

    // MiniMax-M2.7 style MoE at 87.2 GiB on 112 GiB Strix Halo: ROCm -ub 2048 inside container suggests -ub 512 & Vulkan RADV
    const moeInsp: HfRepoInspection = {
      repo: 'unsloth/MiniMax-M2.7-GGUF',
      sha: 'dddddddddddddddddddddddddddddddddddddddd',
      pipelineTag: 'text-generation',
      libraryName: 'gguf',
      siblings: [{ path: 'MiniMax-M2.7-UD-Q3_K_S.gguf', bytes: Math.round(87.2 * GIB) }],
      ggufHeader: makeGguf({ kind: 'model', architecture: 'minimax-m2', layers: 62, kvHeads: 8, keyLength: 128, valueLength: 128, contextLength: 196608, parameters: 228_690_000_000 }),
    };
    const rocmRes = buildUserModelAssessment(moeInsp, strixHalo, [], {
      requestedOptions: { requestedQuantization: 'UD-Q3_K_S', requestedContextTokens: 65536, requestedBackend: 'rocm', requestedExecution: 'docker-linux', uBatchSize: 2048, flashAttention: 'on' },
    });
    const vkRes = buildUserModelAssessment(moeInsp, strixHalo, [], {
      requestedOptions: { requestedQuantization: 'UD-Q3_K_S', requestedContextTokens: 65536, requestedBackend: 'vulkan', requestedExecution: 'docker-linux', uBatchSize: 512, flashAttention: 'on' },
    });
    expect((rocmRes.howToRun.expectedMemory.totalMaxGiB ?? 0)).toBeGreaterThan((vkRes.howToRun.expectedMemory.totalMaxGiB ?? 0) + 5);
    expect(rocmRes.howToRun.configurationOptions.some((o) => o.kind === 'switch-backend' && o.suggestedBackend === 'vulkan')).toBe(true);
    expect(rocmRes.howToRun.configurationOptions.some((o) => o.kind === 'lower-ubatch' && o.suggestedUBatchSize === 512)).toBe(true);
  });

  it('supports homogeneous multi-GPU split automatically while requiring opt-in for heterogeneous multi-GPU', () => {
    const insp: HfRepoInspection = {
      repo: 'someone/Llama-70B-GGUF',
      sha: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
      pipelineTag: 'text-generation',
      libraryName: 'gguf',
      siblings: [{ path: 'Llama-70B-Q4_K_M.gguf', bytes: Math.round(39 * GIB) }],
      ggufHeader: makeGguf({ kind: 'model', architecture: 'llama', layers: 80, kvHeads: 8, keyLength: 128, valueLength: 128, contextLength: 32768, parameters: 70_000_000_000 }),
    };
    const dualSame = makeHw({
      platform: 'linux',
      gpus: [
        { id: 'gpu0', name: 'AMD Radeon RX 7900 XTX', vendor: 'amd', vramGiB: 24, freeGiB: 23.5 },
        { id: 'gpu1', name: 'AMD Radeon RX 7900 XTX', vendor: 'amd', vramGiB: 24, freeGiB: 23.5 },
      ],
    });
    const homoRes = buildUserModelAssessment(insp, dualSame, [], { requestedOptions: { requestedContextTokens: 8192 } });
    expect(homoRes.provenance.rawAssessment?.hardwareFit.status).toBe('multi-gpu-split');
    expect(homoRes.canRun.verdict).toBe('compatible-with-changes');

    const dualHetero = makeHw({
      platform: 'linux',
      gpus: [
        { id: 'gpu0', name: 'NVIDIA GeForce RTX 4090', vendor: 'nvidia', vramGiB: 24, freeGiB: 23.5 },
        { id: 'gpu1', name: 'AMD Radeon RX 7900 XTX', vendor: 'amd', vramGiB: 24, freeGiB: 23.5 },
      ],
    });
    const heteroDefault = buildUserModelAssessment(insp, dualHetero, [], { requestedOptions: { requestedContextTokens: 8192 } });
    expect(heteroDefault.provenance.rawAssessment?.hardwareFit.status).not.toBe('multi-gpu-split');
    const heteroOptIn = buildUserModelAssessment(insp, dualHetero, [], { requestedOptions: { requestedContextTokens: 8192, allowMultiGpuSplit: true } });
    expect(heteroOptIn.provenance.rawAssessment?.hardwareFit.status).toBe('multi-gpu-split');
  });

  it('preserves verified-vs-analytical discrepancy transparently and never fabricates throughput', () => {
    const hw = makeHw({ gpus: [{ id: 'gpu0', name: 'AMD Radeon AI PRO R9700', vendor: 'amd', vramGiB: 32, freeGiB: 28 }] });
    const insp: HfRepoInspection = {
      repo: 'someone/Tight-30B-GGUF',
      sha: 'ffffffffffffffffffffffffffffffffffffffff',
      pipelineTag: 'text-generation',
      libraryName: 'gguf',
      siblings: [{ path: 'Tight-30B-Q6_K.gguf', bytes: Math.round(25.5 * GIB) }],
      ggufHeader: makeGguf({ kind: 'model', architecture: 'llama', layers: 40, kvHeads: 8, keyLength: 128, valueLength: 128, contextLength: 32768, parameters: 30_000_000_000 }),
    };
    const verified: BenchmarkRecord = {
      id: 'local-tight-30b',
      modelId: 'tight-30b',
      repo: 'someone/Tight-30B-GGUF',
      quantization: 'Q6_K',
      hardware: { gpu: { name: 'AMD Radeon AI PRO R9700', vendor: 'amd', vramGiB: 32, count: 1 }, os: { family: 'windows' } },
      runtime: { engine: 'llama-cpp', version: 'b9000', backend: 'vulkan', execution: 'native', gpuLayers: 99, kvCacheType: 'f16', flashAttention: 'on', concurrentRequests: 1 },
      context: { configuredTokens: 32768, servedTokens: 32768 },
      outcome: { status: 'success', failureKind: 'none', summary: 'Ran GPU-resident locally.' },
      workload: { method: 'llama-bench' },
      metrics: { peakVramGiB: 27.1, measurements: [{ promptTokens: 512, prefillTokPerSec: 420, decodeTokPerSec: 34.5 }] },
      provenance: { evidenceTier: 'first-party-local', measuredOnThisPc: true, confidence: 'high', sourceName: 'Local test', recordedAt: '2026-11-23', reproducible: true },
    };
    const res = buildUserModelAssessment(insp, hw, [verified], {
      requestedOptions: { requestedQuantization: 'Q6_K', requestedContextTokens: 32768, requestedBackend: 'vulkan' },
    });
    expect(res.canRun.verdict).toBe('verified-working');
    expect(res.howWell.tier).toBe('verified-exact');
    expect(res.howWell.exactMeasured?.decodeTokPerSec).toBe(34.5);
    expect(res.howWell.exactMeasured?.recordId).toBe('local-tight-30b');
    expect(res.howToRun.expectedMemory.basis).toBe('measured');
    expect(res.howToRun.expectedMemory.totalMinGiB).toBe(27.1);
    expect(res.howToRun.expectedMemory.totalMaxGiB).toBe(27.1);
    expect(res.howWell.discrepancyNote).not.toBeNull();
    expect(res.howWell.discrepancyNote?.recordId).toBe('local-tight-30b');
  });

  it('H1: matches exact benchmark by matchedRecordId only and never marks borrowed VRAM or analytical totals as measured', () => {
    const hw = makeHw({
      platform: 'linux',
      ramGiB: 128,
      gpus: [{ id: 'gpu0', name: 'AMD Radeon 8060S (Ryzen AI Max+ 395 Strix Halo)', vendor: 'amd', vramGiB: 112, freeGiB: 112, integrated: true }],
    });
    const insp: HfRepoInspection = {
      repo: 'org/SharedSource-32B-GGUF',
      sha: '1234567890abcdef1234567890abcdef12345678',
      pipelineTag: 'text-generation',
      libraryName: 'gguf',
      siblings: [{ path: 'SharedSource-32B-Q4_K_M.gguf', bytes: Math.round(18.5 * GIB) }],
      ggufHeader: makeGguf({ kind: 'model', architecture: 'qwen2', layers: 64, kvHeads: 8, keyLength: 128, valueLength: 128, contextLength: 131072, parameters: 32_000_000_000 }),
    };
    // Two records from the SAME sourceName & backend: 4K has peakVramGiB=21.2 & decode=40, 65K has NO peakVramGiB & decode=18.5
    const rec4k: BenchmarkRecord = {
      id: 'kyuz0-4k-with-vram',
      modelId: 'shared-32b',
      repo: insp.repo,
      quantization: 'Q4_K_M',
      hardware: { gpu: { name: 'AMD Radeon 8060S (Ryzen AI Max+ 395 Strix Halo)', vendor: 'amd', vramGiB: 112, count: 1 }, os: { family: 'linux' } },
      runtime: { engine: 'llama-cpp', version: 'b5000', backend: 'vulkan', execution: 'docker-linux', gpuLayers: 99, kvCacheType: 'f16', flashAttention: 'on', concurrentRequests: 1 },
      context: { configuredTokens: 4096, servedTokens: 4096 },
      outcome: { status: 'success', failureKind: 'none', summary: '4K run' },
      workload: { method: 'llama-bench' },
      metrics: { peakVramGiB: 21.2, measurements: [{ promptTokens: 512, decodeTokPerSec: 40.0 }] },
      provenance: { evidenceTier: 'published-benchmark', confidence: 'high', sourceName: 'kyuz0 toolbox', sourceUrl: 'https://example.com/kyuz0/4k', recordedAt: '2026-11-23', reproducible: true },
    };
    const rec65k: BenchmarkRecord = {
      ...rec4k,
      id: 'kyuz0-65k-no-vram',
      context: { configuredTokens: 65536, servedTokens: 65536 },
      outcome: { status: 'success', failureKind: 'none', summary: '65K run' },
      metrics: { measurements: [{ promptTokens: 65536, decodeTokPerSec: 18.5 }] },
    };
    // Also add another-card record from the SAME sourceName with peakVramGiB=99.9 to prove it is never picked
    const otherCardRec: BenchmarkRecord = {
      ...rec4k,
      id: 'kyuz0-other-card',
      hardware: { gpu: { name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia', vramGiB: 16, count: 1 }, os: { family: 'windows' } },
      context: { configuredTokens: 131072, servedTokens: 131072 },
      metrics: { peakVramGiB: 99.9, measurements: [{ promptTokens: 512, decodeTokPerSec: 111.1 }] },
    };

    const res = buildUserModelAssessment(insp, hw, [otherCardRec, rec4k, rec65k], {
      requestedOptions: { requestedQuantization: 'Q4_K_M', requestedContextTokens: 65536, requestedBackend: 'vulkan', requestedExecution: 'docker-linux' },
    });
    expect(res.howWell.exactMeasured?.recordId).toBe('kyuz0-65k-no-vram');
    expect(res.howWell.exactMeasured?.decodeTokPerSec).toBe(18.5);
    // Because kyuz0-65k-no-vram has no peakVramGiB, expectedMemory.basis MUST stay 'estimated' (never 'measured' with analytical or borrowed 4K VRAM!)
    expect(res.howToRun.expectedMemory.basis).toBe('estimated');
    expect(res.howToRun.expectedMemory.measuredPeakVramGiB).toBeNull();
  });

  it('M2 + N5: same-card-elsewhere run gets measured-same-card verdict (never verified-working), and catalog run with unstated OS never falsely matches Windows', () => {
    const hw = makeHw({ gpus: [{ id: 'gpu0', name: 'AMD Radeon AI PRO R9700', vendor: 'amd', vramGiB: 32, freeGiB: 30 }] });
    const insp: HfRepoInspection = {
      repo: 'org/M2-Model-GGUF',
      sha: 'abcdefabcdefabcdefabcdefabcdefabcdefabcd',
      pipelineTag: 'text-generation',
      libraryName: 'gguf',
      siblings: [{ path: 'M2-Model-Q4_K_M.gguf', bytes: Math.round(8 * GIB) }],
      ggufHeader: makeGguf({ kind: 'model', architecture: 'llama', layers: 32, kvHeads: 8, keyLength: 128, valueLength: 128, contextLength: 131072, parameters: 14_000_000_000 }),
    };
    const shippedLike: BenchmarkRecord = {
      id: 'shipped-r9700-run', // No 'cat-' prefix: must be recognized by provenance.origin field, not id convention!
      modelId: 'm2-model',
      repo: insp.repo,
      quantization: 'Q4_K_M',
      hardware: { gpu: { name: 'AMD Radeon AI PRO R9700', vendor: 'amd', vramGiB: 32, count: 1 }, os: { family: 'windows' } },
      runtime: { engine: 'llama-cpp', version: 'b9000', backend: 'vulkan', execution: 'native', gpuLayers: 99, kvCacheType: 'f16', flashAttention: 'on', concurrentRequests: 1 },
      context: { configuredTokens: 65536, servedTokens: 65536 },
      outcome: { status: 'success', failureKind: 'none', summary: 'Shipped R9700 run.' },
      workload: { method: 'llama-bench' },
      metrics: { peakVramGiB: 12.7, vramScope: 'whole-card', measurements: [{ promptTokens: 512, decodeTokPerSec: 88.0 }] },
      provenance: { evidenceTier: 'first-party-local', measuredOnThisPc: false, origin: 'shipped-catalog', confidence: 'high', sourceName: 'Shipped catalog', recordedAt: '2026-11-23', reproducible: true },
    };
    const res = buildUserModelAssessment(insp, hw, [shippedLike], {
      requestedOptions: { requestedQuantization: 'Q4_K_M', requestedContextTokens: 32768, requestedBackend: 'vulkan' },
    });
    expect(res.provenance.evidenceLevel).toBe(2);
    expect(res.canRun.verdict).toBe('measured-same-card');
    expect(res.canRun.label).toBe('Measured on the same card elsewhere');
    expect(res.canRun.label).not.toMatch(/verified/i);
    expect(res.canRun.headline).toMatch(/same card elsewhere/i);
    expect(res.canRun.headline).not.toMatch(/locally/i);
    expect(res.howWell.tier).toBe('published-exact');
    expect(res.howWell.exactMeasured?.evidenceTier).toBe('shipped-catalog');
    // Conversely, a 'cat-' id WITHOUT provenance.origin === 'shipped-catalog' must NOT be tagged 'shipped-catalog'
    const fakeCatPrefix: BenchmarkRecord = {
      ...shippedLike,
      id: 'cat-not-actually-shipped',
      provenance: { evidenceTier: 'published-benchmark', confidence: 'high', sourceName: 'External', sourceUrl: 'https://example.com/run/1', recordedAt: '2026-11-23', reproducible: true },
    };
    const resFakePrefix = buildUserModelAssessment(insp, hw, [fakeCatPrefix], {
      requestedOptions: { requestedQuantization: 'Q4_K_M', requestedContextTokens: 32768, requestedBackend: 'vulkan' },
    });
    expect(resFakePrefix.howWell.exactMeasured?.evidenceTier).toBe('published-benchmark');
    // N5: measured peak from a longer window (65,536 vs 32,768) and whole-card scope are explicitly noted in memoryLines
    expect(res.howToRun.expectedMemory.lines.some((l) => /65,536 tokens.*longer than the requested 32,768/i.test(l))).toBe(true);
    expect(res.howToRun.expectedMemory.lines.some((l) => /whole-card usage/i.test(l))).toBe(true);

    // M2 unknown-OS regression (fails without the inferOs fix: old inferOs('AMD Radeon AI PRO R9700') invented 'windows' and gave L2/L1!)
    const catView: CatalogView = {
      models: [{
        origin: 'shipped',
        from: 'shipped',
        id: 'm2-unstated-os',
        name: 'M2 Unstated OS',
        kind: 'text',
        source: { kind: 'huggingface', repo: insp.repo, revision: insp.sha! },
        files: [{ path: 'M2-Model-Q4_K_M.gguf', role: 'model', bytes: Math.round(8 * GIB) }],
        quantization: 'Q4_K_M',
        contextTokens: 32768,
      }],
      engines: [{ origin: 'shipped', from: 'shipped', id: 'llama-vk', name: 'llama.cpp Vulkan', kind: 'llama-cpp', homepage: 'https://example.com/llama' }],
      profiles: [{
        origin: 'shipped',
        from: 'shipped',
        id: 'p-unstated',
        name: 'Unstated OS Profile',
        engine: 'llama-vk',
        model: 'm2-unstated-os',
        settings: { contextTokens: 32768 },
        measured: [{
          on: 'AMD Radeon AI PRO R9700', // Note: NO OS name in `on` text!
          by: 'catalog',
          build: 'b9000',
          servedWindow: 32768,
          speeds: [{ promptTokens: 512, decodeTokPerSec: 88.0 }],
          at: '2026-11-23',
        }],
      }],
    };
    const projected = recordsFromCatalog(catView).benchmarks;
    expect(projected[0]!.hardware.os.family).toBe('unknown');
    const resFromCat = buildUserModelAssessment(insp, hw, projected, {
      requestedOptions: { requestedQuantization: 'Q4_K_M', requestedContextTokens: 32768, requestedBackend: 'vulkan' },
    });
    expect(resFromCat.provenance.evidenceLevel).toBe(3);
    expect(resFromCat.howWell.tier).toBe('comparable-hardware');
    expect(resFromCat.canRun.verdict).not.toBe('verified-working');
    expect(resFromCat.canRun.verdict).not.toBe('measured-same-card');
  });

  it('M6: setup walk (windowChoices), one-press card (windowLadder), Find a model (openView), benchmarks table (evaluateCompatibility), and Model Intelligence all give the exact cockpit fit answer on 16 GiB Windows at 131K', () => {
    // The owner’s 2026-11-24 decision: keep the existing cockpit estimateFit (weights + KV + 1 GiB margin; NO unmeasured WDDM reserve,
    // long-context scratch, or hybrid term) so every surface gives the exact same answer the cockpit gives today.
    // 16 GiB Windows card (13 GiB free, 3 GiB desktop used -> 12.0 GiB room after 1 GiB margin):
    //   - 9.5 GiB weights + 1.75 GiB KV at 131,072 = 11.25 GiB <= 12.0 GiB room -> ALL 5 surfaces say FITS at 131,072!
    //   - 11.0 GiB weights + 1.75 GiB KV at 131,072 = 12.75 GiB > 12.0 GiB room (but 11.875 <= 12.0 at 65,536) -> ALL 5 surfaces say does NOT fit 131,072, FITS 65,536!
    const win16g = makeHw({
      platform: 'win32',
      gpus: [{ id: 'gpu0', name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia', vramGiB: 16, freeGiB: 13 }],
    });
    const card = fitCards(win16g)[0]!;
    const weightBytes = Math.round(9.5 * GIB);
    const sha = '9999999999999999999999999999999999999999';
    const fileSha = 'b'.repeat(64);
    const ggufFacts = makeGguf({
      kind: 'model',
      architecture: 'llama',
      layers: 14,
      kvHeads: 2,
      keyLength: 128,
      valueLength: 128,
      contextLength: 131072,
      parameters: 14_000_000_000,
    });
    const listing: HubListing = {
      repo: 'org/Aligned-14B-GGUF',
      revision: 'main',
      sha,
      gated: false,
      licence: 'apache-2.0',
      truncated: false,
      skipped: 0,
      stated: { contextTokens: 131072, parameters: 14_000_000_000, architecture: 'llama' },
      files: [{ path: 'Aligned-14B-Q4_K_M.gguf', bytes: weightBytes, sha256: fileSha }],
    };
    const header: HubHeader = { file: 'Aligned-14B-Q4_K_M.gguf', facts: ggufFacts, readBytes: 1024 * 1024 };
    const libModel: LibraryModel = {
      id: 'lib-1',
      folder: 'D:\\models',
      path: 'D:\\models\\Aligned-14B-Q4_K_M.gguf',
      relative: 'Aligned-14B-Q4_K_M.gguf',
      fileName: 'Aligned-14B-Q4_K_M.gguf',
      format: 'gguf',
      role: 'model',
      bytes: weightBytes,
      parts: { found: 1, expected: null },
      modifiedAt: '2026-11-24T00:00:00Z',
      header: { state: 'read', facts: ggufFacts, readBytes: 1024 * 1024 },
      usedBy: [],
    };
    const insp: HfRepoInspection = {
      repo: listing.repo,
      sha,
      pipelineTag: 'text-generation',
      libraryName: 'gguf',
      siblings: [{ path: 'Aligned-14B-Q4_K_M.gguf', bytes: weightBytes, sha256: fileSha }],
      ggufHeader: ggufFacts,
    };
    const model: IntelModel = {
      id: 'aligned-14b',
      name: 'Aligned 14B',
      family: 'Llama',
      kind: 'text',
      source: { kind: 'huggingface', repo: listing.repo, revision: sha },
      totalParameters: 14_000_000_000,
      isMoe: false,
      architecture: 'llama',
      arch: { layers: 14, kvHeads: 2, keyLength: 128, valueLength: 128 },
      capabilities: ['general'],
      nativeContextTokens: 131072,
      quantization: 'Q4_K_M',
      downloadBytes: weightBytes,
      fileSet: [{ path: 'Aligned-14B-Q4_K_M.gguf', role: 'model', bytes: weightBytes }],
    };

    // 1. Setup walk (windowChoices)
    const walkOpts = windowChoices(libModel, weightBytes, card);
    expect(walkOpts.find((o) => o.tokens === 131072)?.fits).toBe(true);

    // 2. One-press card (windowLadder)
    const ladder = windowLadder({ bytes: weightBytes, facts: ggufFacts, card, hw: win16g });
    expect(ladder.chosen).toBe(131072);
    expect(ladder.fits).toBe(true);

    // 3. Find a model on Hugging Face (openView)
    const opened = openView({ listing, header, hardware: win16g });
    expect(opened.choices[0]!.window).toBe(131072);

    // 4. Benchmarks table (evaluateCompatibility)
    const table131k = evaluateCompatibility({ model, contextTokens: 131072, gpuId: 'gpu0', kvCacheType: 'f16' }, win16g, []);
    expect(table131k.status).toBe('estimated-compatible');

    // 5. Model Intelligence (analyzeHuggingFaceRepo + buildUserModelAssessment)
    const hf131k = analyzeHuggingFaceRepo(insp, win16g, [], { gpuId: 'gpu0', requestedQuantization: 'Q4_K_M', requestedContextTokens: 131072, kvCacheType: 'f16' });
    const assessed = buildUserModelAssessment(insp, win16g, [], { requestedOptions: { gpuId: 'gpu0', requestedQuantization: 'Q4_K_M', requestedContextTokens: 131072, kvCacheType: 'f16' } });
    expect(hf131k.hardwareFit.status).toBe('gpu-resident');
    expect(assessed.canRun.verdict).toBe('likely-compatible');
    expect(assessed.howToRun.expectedMemory.basis).toBe('estimated');
    expect(assessed.howToRun.expectedMemory.lines.some((l) => /estimate only \(not measured\)/i.test(l))).toBe(true);
    const hfCtx131k = hf131k.contextAssessments.find((c) => c.contextTokens === 131072);
    expect(hfCtx131k?.estimatedVramGiB).toBe(Number(((table131k.memory.totalRequiredBytes ?? 0) / GIB).toFixed(1)));

    // Boundary check: 11.0 GiB weights exceeds 12.0 GiB room at 131K (12.75 GiB) -> ALL surfaces agree 131K does NOT fit and 65,536 FITS
    const heavyBytes = Math.round(11.0 * GIB);
    const heavyWalk = windowChoices({ ...libModel, bytes: heavyBytes }, heavyBytes, card);
    expect(heavyWalk.find((o) => o.tokens === 131072)?.fits).toBe(false);
    expect(heavyWalk.find((o) => o.tokens === 65536)?.fits).toBe(true);
    const heavyOpened = openView({ listing: { ...listing, files: [{ path: 'Aligned-14B-Q4_K_M.gguf', bytes: heavyBytes, sha256: fileSha }] }, header, hardware: win16g });
    expect(heavyOpened.choices[0]!.window).toBe(65536);
    const heavyTable = evaluateCompatibility({ model: { ...model, downloadBytes: heavyBytes, fileSet: [{ path: 'Aligned-14B-Q4_K_M.gguf', role: 'model', bytes: heavyBytes }] }, contextTokens: 131072, gpuId: 'gpu0', kvCacheType: 'f16' }, win16g, []);
    expect(heavyTable.status).toBe('cpu-offload-required');
    const heavyHf = analyzeHuggingFaceRepo({ ...insp, siblings: [{ path: 'Aligned-14B-Q4_K_M.gguf', bytes: heavyBytes, sha256: fileSha }] }, win16g, [], { gpuId: 'gpu0', requestedQuantization: 'Q4_K_M', requestedContextTokens: 131072, kvCacheType: 'f16' });
    expect(heavyHf.hardwareFit.status).toBe('cpu-offload');
  });

  it('builds structured unavailable assessments cleanly for gated/404/offline cases', () => {
    const res = buildUnavailableAssessment({
      repo: 'meta-llama/Llama-3.3-70B-Instruct',
      failureCategory: 'gated-access',
      headline: 'Gated repository — access required',
      explanation: 'Accept license on Hugging Face.',
    });
    expect(res.canRun.verdict).toBe('unknown-missing-evidence');
    expect(res.canRun.failureCategory).toBe('gated-access');
    expect(res.provenance.cacheStatus).toBe('unavailable');
    expect(res.howWell.tier).toBe('unknown');
  });
});
