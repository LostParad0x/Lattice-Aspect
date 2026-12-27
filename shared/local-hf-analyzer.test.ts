import { describe, expect, it } from 'vitest';
import type { HardwareProfile } from './local-hardware.js';
import type { BenchmarkRecord } from './local-intelligence.js';
import {
  analyzeHuggingFaceRepo,
  parseHfTarget,
  revisionCacheKey,
  summarizeCoverage,
  type HfRepoInspection,
} from './local-hf-analyzer.js';

const GIB = 1024 ** 3;
const SHA = (ch: string) => ch.repeat(40);

const WORKSTATION_HW: HardwareProfile = {
  at: '2026-11-23T11:00:00Z',
  tookMs: 40,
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
  memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 44 * GIB, source: 'node-os' } },
  routes: [
    { name: 'Vulkan', state: 'available', evidence: 'vulkan-1.dll', source: 'system32' },
    { name: 'CUDA', state: 'available', evidence: 'nvcuda.dll', source: 'system32' },
    { name: 'HIP', state: 'available', evidence: 'amdhip64_7.dll', source: 'system32' },
    { name: 'CPU', state: 'available', evidence: 'CPU', source: 'none' },
  ],
  sources: [],
  notes: [],
};

/** 18 varied, previously unseen Hugging Face repository archetypes spanning every category in Section 7. */
const UNSEEN_CORPUS: HfRepoInspection[] = [
  // 1. Unseen multi-quant GGUF 14B coder — skips BF16 (28 GiB) and auto-picks Q8_0 (15.1 GiB) to fit GPU-resident on R9700 at 131K
  {
    repo: 'community-quant/ExampleCoder-14B-GGUF', sha: SHA('1'), pipelineTag: 'text-generation', libraryName: 'gguf', licence: 'apache-2.0',
    siblings: [
      { path: 'ExampleCoder-14B-Q4_K_M.gguf', bytes: Math.round(8.6 * GIB) },
      { path: 'ExampleCoder-14B-Q8_0.gguf', bytes: Math.round(15.1 * GIB) },
      { path: 'ExampleCoder-14B-BF16.gguf', bytes: Math.round(28.0 * GIB) },
    ],
    ggufHeader: { version: 3, architecture: 'qwen2', name: 'ExampleCoder-14B', sizeLabel: '14B', parameters: 14_800_000_000, quantization: 'Q4_K_M', quantSource: 'header', contextLength: 131072, layers: 48, kvHeads: 4, keyLength: 128, valueLength: 128, tensorCount: 500, headerBytes: 65536, splitCount: null, kind: 'model', notes: [] },
  },
  // 2. Unseen 70B dense GGUF — requires CPU offload on R9700, technically loads but NOT practically usable
  {
    repo: 'bartowski/ExampleDense-70B-Instruct-GGUF', sha: SHA('2'), pipelineTag: 'text-generation', libraryName: 'gguf', licence: 'llama3.3',
    siblings: [{ path: 'ExampleDense-70B-Q4_K_M.gguf', bytes: Math.round(42.5 * GIB) }],
    ggufHeader: { version: 3, architecture: 'llama', name: 'ExampleDense-70B', sizeLabel: '70B', parameters: 70_600_000_000, quantization: 'Q4_K_M', quantSource: 'header', contextLength: 131072, layers: 80, kvHeads: 8, keyLength: 128, valueLength: 128, tensorCount: 700, headerBytes: 65536, splitCount: null, kind: 'model', notes: [] },
  },
  // 3. Unseen 405B BF16 Safetensors — exceeds VRAM + 64 GB RAM
  {
    repo: 'meta-example/Giant-405B-BF16', sha: SHA('3'), pipelineTag: 'text-generation', libraryName: 'transformers', licence: 'llama3.1',
    siblings: [{ path: 'model-00001-of-00191.safetensors', bytes: Math.round(810 * GIB) }],
    safetensors: { total: 405_000_000_000, parameters: { BF16: 405_000_000_000 } },
    transformersConfig: { model_type: 'llama', num_hidden_layers: 126, num_attention_heads: 128, num_key_value_heads: 8, hidden_size: 16384, max_position_embeddings: 131072 },
  },
  // 4. Unseen AWQ/FP8 vLLM Safetensors model — conditional WSL2/Docker setup on Windows
  {
    repo: 'org-example/Reasoning-32B-FP8', sha: SHA('4'), pipelineTag: 'text-generation', libraryName: 'transformers', licence: 'apache-2.0',
    siblings: [{ path: 'model-00001-of-00007.safetensors', bytes: Math.round(22 * GIB) }],
    transformersConfig: { model_type: 'qwen2', num_hidden_layers: 64, num_attention_heads: 40, num_key_value_heads: 8, hidden_size: 5120, max_position_embeddings: 131072, quantization_config: { quant_method: 'fp8', bits: 8 } },
  },
  // 5. Unseen Multimodal VLM GGUF with mmproj vision projector
  {
    repo: 'unsloth/VisionChat-12B-GGUF', sha: SHA('5'), pipelineTag: 'image-text-to-text', libraryName: 'gguf', licence: 'apache-2.0',
    siblings: [
      { path: 'VisionChat-12B-Q4_K_M.gguf', bytes: Math.round(7.4 * GIB) },
      { path: 'mmproj-VisionChat-12B-F16.gguf', bytes: Math.round(0.95 * GIB) },
    ],
    ggufHeader: { version: 3, architecture: 'gemma3', name: 'VisionChat-12B', sizeLabel: '12B', parameters: 12_200_000_000, quantization: 'Q4_K_M', quantSource: 'header', contextLength: 131072, layers: 48, kvHeads: 8, keyLength: 256, valueLength: 256, tensorCount: 400, headerBytes: 65536, splitCount: null, kind: 'model', notes: [] },
  },
  // 6. Unseen Diffusers Image Generation model (requires ComfyUI + text encoders + VAE)
  {
    repo: 'black-forest-example/Flux-Dev-2', sha: SHA('6'), pipelineTag: 'text-to-image', libraryName: 'diffusers', licence: 'other',
    siblings: [
      { path: 'model_index.json', bytes: 1024 },
      { path: 'transformer/diffusion_pytorch_model.safetensors', bytes: Math.round(22.4 * GIB) },
      { path: 'vae/diffusion_pytorch_model.safetensors', bytes: Math.round(0.32 * GIB) },
    ],
    modelIndex: { _class_name: 'FluxPipeline', components: ['transformer', 'text_encoder', 'text_encoder_2', 'vae', 'scheduler'] },
  },
  // 7. Unseen Diffusers Video Generation model (40 GiB — needs ComfyUI dynamic VRAM + fast-disk on 32 GB R9700)
  {
    repo: 'video-org/OpenVideo-14B-T2V', sha: SHA('7'), pipelineTag: 'text-to-video', libraryName: 'diffusers', licence: 'apache-2.0',
    siblings: [
      { path: 'model_index.json', bytes: 1024 },
      { path: 'transformer/model.safetensors', bytes: Math.round(28 * GIB) },
      { path: 'text_encoder/model.safetensors', bytes: Math.round(11 * GIB) },
      { path: 'vae/model.safetensors', bytes: Math.round(0.5 * GIB) },
    ],
    modelIndex: { _class_name: 'WanVideoPipeline', components: ['transformer', 'text_encoder', 'vae'] },
  },
  // 8. Unseen Embedding model
  {
    repo: 'BAAI/bge-m3-GGUF', sha: SHA('8'), pipelineTag: 'feature-extraction', libraryName: 'gguf', licence: 'mit',
    siblings: [{ path: 'bge-m3-Q8_0.gguf', bytes: Math.round(0.6 * GIB) }],
    ggufHeader: { version: 3, architecture: 'xlm-roberta', name: 'bge-m3', sizeLabel: '568M', parameters: 568_000_000, quantization: 'Q8_0', quantSource: 'header', contextLength: 8192, layers: 24, kvHeads: 16, keyLength: 64, valueLength: 64, tensorCount: 200, headerBytes: 16384, splitCount: null, kind: 'model', notes: [] },
  },
  // 9. Unseen Reranker model
  {
    repo: 'jinaai/jina-reranker-v2-base-GGUF', sha: SHA('9'), pipelineTag: 'text-ranking', libraryName: 'gguf', licence: 'apache-2.0',
    siblings: [{ path: 'jina-reranker-v2-Q8_0.gguf', bytes: Math.round(0.32 * GIB) }],
    ggufHeader: { version: 3, architecture: 'bert', name: 'jina-reranker-v2', sizeLabel: '278M', parameters: 278_000_000, quantization: 'Q8_0', quantSource: 'header', contextLength: 1024, layers: 12, kvHeads: 12, keyLength: 64, valueLength: 64, tensorCount: 150, headerBytes: 16384, splitCount: null, kind: 'model', notes: [] },
  },
  // 10. Unseen ASR Speech model (ONNX / sherpa-onnx)
  {
    repo: 'speech-org/parakeet-tdt-0.6b-onnx', sha: SHA('a'), pipelineTag: 'automatic-speech-recognition', tags: ['onnx', 'asr'], licence: 'cc-by-4.0',
    siblings: [{ path: 'encoder-model.int8.onnx', bytes: Math.round(0.62 * GIB) }, { path: 'decoder.onnx', bytes: Math.round(0.05 * GIB) }],
  },
  // 11. Unseen TTS Audio model
  {
    repo: 'tts-org/OpenVoice-TTS-1B-GGUF', sha: SHA('b'), pipelineTag: 'text-to-speech', libraryName: 'gguf', tags: ['tts'], licence: 'apache-2.0',
    siblings: [{ path: 'openvoice-tts-1b-Q4_K_M.gguf', bytes: Math.round(0.8 * GIB) }],
  },
  // 12. Unseen Apple MLX repo — unsupported OS on Windows
  {
    repo: 'mlx-community/Qwen3-32B-4bit', sha: SHA('c'), pipelineTag: 'text-generation', libraryName: 'mlx', tags: ['mlx'], licence: 'apache-2.0',
    siblings: [{ path: 'model.safetensors', bytes: Math.round(18 * GIB) }],
  },
  // 13. Unseen ExLlamaV2 repo — unsupported on AMD R9700, conditional CUDA on RTX 4080 Super
  {
    repo: 'turboderp/Example-12B-exl2', sha: SHA('d'), pipelineTag: 'text-generation', tags: ['exl2'], licence: 'apache-2.0',
    siblings: [{ path: 'output.safetensors', bytes: Math.round(7.5 * GIB) }],
    transformersConfig: { model_type: 'mistral', num_hidden_layers: 40, num_attention_heads: 32, num_key_value_heads: 8, hidden_size: 5120, max_position_embeddings: 32768 },
  },
  // 14. Unseen PEFT LoRA Adapter — non-standalone, names base model
  {
    repo: 'dev-user/sql-coder-lora-adapter', sha: SHA('e'), libraryName: 'peft', tags: ['peft', 'lora'], licence: 'apache-2.0',
    siblings: [{ path: 'adapter_config.json', bytes: 600 }, { path: 'adapter_model.safetensors', bytes: Math.round(0.18 * GIB) }],
    adapterConfig: { peft_type: 'LORA', base_model_name_or_path: 'Qwen/Qwen2.5-Coder-14B-Instruct', r: 32 },
  },
  // 15. Unseen Component-only repo (vision projector + imatrix only)
  {
    repo: 'quant-org/Example-mmproj-only', sha: SHA('f'), libraryName: 'gguf',
    siblings: [{ path: 'mmproj-Example-F16.gguf', bytes: Math.round(0.9 * GIB) }, { path: 'imatrix.gguf', bytes: 500_000 }],
  },
  // 16. Unseen GGUF repo with missing layer facts & no config.json — Level 5 Insufficient information
  {
    repo: 'mystery-org/NoHeader-8B-GGUF', sha: SHA('0'), pipelineTag: 'text-generation', libraryName: 'gguf',
    siblings: [{ path: 'NoHeader-8B-Q4_K_M.gguf', bytes: Math.round(4.9 * GIB) }],
  },
  // 17. Unseen repo with conflicting native context lengths (HF GGUF 131K vs config.json 32K)
  {
    repo: 'conflict-org/MixedContext-8B-GGUF', sha: SHA('1'), pipelineTag: 'text-generation', libraryName: 'gguf',
    siblings: [{ path: 'MixedContext-8B-Q4_K_M.gguf', bytes: Math.round(4.8 * GIB) }],
    hfGguf: { total: 8_000_000_000, architecture: 'llama', contextLength: 131072 },
    transformersConfig: { model_type: 'llama', num_hidden_layers: 32, num_attention_heads: 32, num_key_value_heads: 8, hidden_size: 4096, max_position_embeddings: 32768 },
  },
  // 18. Unseen gated repo hiding file sizes & config
  {
    repo: 'gated-org/Proprietary-24B', sha: SHA('2'), gated: 'manual', pipelineTag: 'text-generation', libraryName: 'transformers', licence: 'other',
    siblings: [{ path: 'README.md', bytes: 4096 }],
  },
];

describe('parseHfTarget and revisionCacheKey', () => {
  it('accepts bare owner/repo and full HF URLs and rejects datasets, spaces, invalid revisions (M8), and non-HF hosts', () => {
    expect(parseHfTarget('unsloth/Qwen3.6-35B-A3B-GGUF')).toEqual({ ok: true, repo: 'unsloth/Qwen3.6-35B-A3B-GGUF' });
    expect(parseHfTarget('https://huggingface.co/unsloth/Qwen3.6-35B-A3B-GGUF/tree/main')).toEqual({ ok: true, repo: 'unsloth/Qwen3.6-35B-A3B-GGUF', revision: 'main' });
    expect(parseHfTarget('https://huggingface.co/datasets/llmspeed/llm-speed-benchmarks').ok).toBe(false);
    expect(parseHfTarget('https://example.com/owner/repo').ok).toBe(false);
    expect(parseHfTarget('http://huggingface.co/owner/repo').ok).toBe(false);
    // M8: invalid revision segment must be rejected rather than silently turned into main
    expect(parseHfTarget('https://huggingface.co/org/model/tree/refs%2Fpr%2F5').ok).toBe(false);
    expect(parseHfTarget('https://huggingface.co/org/model/blob/bad%20rev/model.gguf').ok).toBe(false);
  });

  it('keys revision cache immutably by 40-hex commit', () => {
    expect(revisionCacheKey('Unsloth/Qwen3.6-35B-A3B-GGUF', SHA('A'))).toBe(`unsloth/qwen3.6-35b-a3b-gguf@${SHA('a')}`);
    expect(revisionCacheKey('Unsloth/Qwen3.6-35B-A3B-GGUF', null)).toBe('unsloth/qwen3.6-35b-a3b-gguf@unpinned');
  });
});

describe('Broad Hugging Face coverage across 18 unseen repositories', () => {
  it('classifies and produces honest 5-dimension assessments across every required modality and edge case on R9700', () => {
    const assessments = UNSEEN_CORPUS.map((repo) => analyzeHuggingFaceRepo(repo, WORKSTATION_HW, [], { gpuId: '7551' }));
    const byRepo = new Map(assessments.map((a) => [a.repo, a]));

    // 1. Fits GPU-resident (Level 4 analytical, speed unknown; skips BF16 and picks Q8_0 for 131K KV room)
    const coder14 = byRepo.get('community-quant/ExampleCoder-14B-GGUF')!;
    expect(coder14.role).toBe('llm');
    expect(coder14.recommendedQuantization).toBe('Q8_0');
    expect(coder14.hardwareFit.status).toBe('gpu-resident');
    expect(coder14.hardwareFit.practicallyUsable).toBe(true);
    expect(coder14.evidenceLevel).toBe(4);
    expect(coder14.performance.status).toBe('unknown');

    // 2. 70B dense — exceeds VRAM+RAM at 131K f16 KV (~86.5 GiB), and at 32K (~54.2 GiB) requires CPU offload (NOT practically usable)
    const dense70 = byRepo.get('bartowski/ExampleDense-70B-Instruct-GGUF')!;
    expect(dense70.hardwareFit.status).toBe('exceeds-resources');
    const dense70At32k = analyzeHuggingFaceRepo(UNSEEN_CORPUS[1]!, WORKSTATION_HW, [], { gpuId: '7551', requestedContextTokens: 32768 });
    expect(dense70At32k.hardwareFit.status).toBe('cpu-offload');
    expect(dense70At32k.hardwareFit.practicallyUsable).toBe(false);
    expect(dense70At32k.executionMode).toBe('native-gpu-offload');

    // 3. 405B BF16 — exceeds VRAM + 64 GB RAM
    const giant = byRepo.get('meta-example/Giant-405B-BF16')!;
    expect(giant.hardwareFit.status).toBe('exceeds-resources');
    expect(giant.summaryStatus).toBe('incompatible');

    // 4. FP8 vLLM model on Windows — requires WSL2 + Docker Desktop bridge
    const vllmFp8 = byRepo.get('org-example/Reasoning-32B-FP8')!;
    expect(vllmFp8.runtimeSupport.status).toBe('conditional-setup');
    expect(vllmFp8.executionMode).toBe('wsl2-container-gpu');
    expect(vllmFp8.runtimeSupport.dependencies.some((d) => d.kind === 'container-bridge')).toBe(true);

    // 5. Multimodal VLM — detects projector dependency
    const vlm = byRepo.get('unsloth/VisionChat-12B-GGUF')!;
    expect(vlm.role).toBe('multimodal-vlm');
    expect(vlm.runtimeSupport.dependencies.some((d) => d.kind === 'vision-projector')).toBe(true);

    // 6 & 7. Image & Video Diffusion — ComfyUI + sub-components + dynamic VRAM guidance
    const img = byRepo.get('black-forest-example/Flux-Dev-2')!;
    expect(img.role).toBe('image-gen');
    expect(img.runtimeSupport.recommendedEngine).toBe('comfyui');
    expect(img.runtimeSupport.dependencies.some((d) => d.kind === 'vae')).toBe(true);
    expect(img.hardwareFit.status).toBe('gpu-resident');

    const vid = byRepo.get('video-org/OpenVideo-14B-T2V')!;
    expect(vid.role).toBe('video-gen');
    expect(vid.hardwareFit.status).toBe('cpu-offload');
    expect(vid.hardwareFit.summary).toMatch(/--enable-dynamic-vram --fast-disk/);

    // 8, 9, 10, 11. Embedding, Reranker, ASR, TTS
    expect(byRepo.get('BAAI/bge-m3-GGUF')!.role).toBe('embedding');
    expect(byRepo.get('jinaai/jina-reranker-v2-base-GGUF')!.role).toBe('reranker');
    expect(byRepo.get('speech-org/parakeet-tdt-0.6b-onnx')!.role).toBe('asr-speech');
    expect(byRepo.get('tts-org/OpenVoice-TTS-1B-GGUF')!.role).toBe('tts-audio');

    // 12 & 13. Platform-locked MLX & CUDA-only EXL2 on AMD R9700
    expect(byRepo.get('mlx-community/Qwen3-32B-4bit')!.runtimeSupport.status).toBe('unsupported-os');
    expect(byRepo.get('turboderp/Example-12B-exl2')!.runtimeSupport.status).toBe('unsupported-arch');
    // Same EXL2 repo on NVIDIA RTX 4080 Super becomes conditional-setup instead of unsupported-arch!
    const exlOnNvidia = analyzeHuggingFaceRepo(UNSEEN_CORPUS[12]!, WORKSTATION_HW, [], { gpuId: '2702' });
    expect(exlOnNvidia.runtimeSupport.status).toBe('conditional-setup');

    // 14 & 15. PEFT LoRA adapter & Component-only repo
    const lora = byRepo.get('dev-user/sql-coder-lora-adapter')!;
    expect(lora.role).toBe('lora-adapter');
    expect(lora.runtimeSupport.status).toBe('non-standalone');
    expect(lora.runtimeSupport.dependencies[0]?.name).toBe('Qwen/Qwen2.5-Coder-14B-Instruct');
    expect(lora.deployment).toBe('not-standalone');

    const comp = byRepo.get('quant-org/Example-mmproj-only')!;
    expect(comp.role).toBe('component-only');
    expect(comp.executionMode).toBe('not-runnable-standalone');

    // 16. Missing layer facts -> Level 5 Insufficient information with explicit missing list
    const missing = byRepo.get('mystery-org/NoHeader-8B-GGUF')!;
    expect(missing.evidenceLevel).toBe(5);
    expect(missing.missingInformation.some((m) => /layer facts/i.test(m))).toBe(true);

    // 17. Conflicting metadata preserved & flagged
    const conflict = byRepo.get('conflict-org/MixedContext-8B-GGUF')!;
    expect(conflict.metadataConflicts).toHaveLength(1);
    expect(conflict.metadataConflicts[0]).toMatch(/131,072.*32,768/);

    // 18. Gated repository hiding files -> Level 5, gated-uninspectable, requires-hf-access
    const gated = byRepo.get('gated-org/Proprietary-24B')!;
    expect(gated.evidenceLevel).toBe(5);
    expect(gated.hardwareFit.status).toBe('gated-uninspectable');
    expect(gated.deployment).toBe('requires-hf-access');

    // Coverage metrics verification
    const report = summarizeCoverage(assessments);
    expect(report.totalRepositories).toBe(18);
    expect(report.classifiedCount).toBe(18);
    expect(report.classifiedRate).toBe(1);
    expect(report.actionableAssessmentCount).toBe(16); // All 18 except #16 (missing header) & #18 (gated hidden files)
    expect(report.byEvidenceLevel[5]).toBe(2);
    expect(report.conflictCount).toBe(1);
    expect(report.incompleteReasons.map((r) => r.repo)).toEqual(expect.arrayContaining(['mystery-org/NoHeader-8B-GGUF', 'gated-org/Proprietary-24B']));
  });

  it('upgrades evidence progressively across Level 3 (comparable hardware) and Level 1 (local verified) without conflating GPUs', () => {
    const repo = UNSEEN_CORPUS[0]!;
    const otherGpuBench: BenchmarkRecord = {
      id: 'b-other-gpu',
      modelId: 'example-coder-14b',
      repo: repo.repo,
      quantization: 'Q4_K_M',
      hardware: { gpu: { name: 'NVIDIA GeForce RTX 4090', vendor: 'nvidia', deviceId: '2684', vramGiB: 24, count: 1 }, os: { family: 'linux' } },
      runtime: { engine: 'llama-cpp', version: 'b12395', backend: 'cuda', execution: 'native' },
      context: { configuredTokens: 131072, servedTokens: 131072 },
      outcome: { status: 'success', failureKind: 'none', summary: 'Ran on RTX 4090' },
      workload: { method: 'llama-bench' },
      metrics: { measurements: [{ promptTokens: 0, decodeTokPerSec: 95.4 }] },
      provenance: { evidenceTier: 'published-benchmark', confidence: 'high', sourceName: 'Example 4090 Bench', sourceUrl: 'https://example.com/4090', recordedAt: '2026-11-20', reproducible: true },
    };

    const l3 = analyzeHuggingFaceRepo(repo, WORKSTATION_HW, [otherGpuBench], { gpuId: '7551', requestedQuantization: 'Q4_K_M' });
    expect(l3.evidenceLevel).toBe(3);
    expect(l3.performance.status).toBe('comparable-hardware');
    expect(l3.performance.summary).toMatch(/NOT measured on your exact setup/);

    const localR9700Bench: BenchmarkRecord = {
      ...otherGpuBench,
      id: 'b-local-r9700',
      hardware: { gpu: { name: 'AMD Radeon AI PRO R9700', vendor: 'amd', deviceId: '7551', vramGiB: 32, count: 1 }, os: { family: 'windows' } },
      runtime: { engine: 'llama-cpp', version: 'b12395', backend: 'vulkan', execution: 'native' },
      metrics: { measurements: [{ promptTokens: 9558, decodeTokPerSec: 72.1 }] },
      provenance: { evidenceTier: 'first-party-local', measuredOnThisPc: true, confidence: 'high', sourceName: 'Local test', recordedAt: '2026-11-23', reproducible: true },
    };
    const l1 = analyzeHuggingFaceRepo(repo, WORKSTATION_HW, [otherGpuBench, localR9700Bench], { gpuId: '7551', requestedQuantization: 'Q4_K_M' });
    expect(l1.evidenceLevel).toBe(1);
    expect(l1.performance.status).toBe('verified');
    expect(l1.performance.decodeTokPerSec).toBe(72.1);
  });

  it('compares with the closest run: this card, then its maker\'s, and a plain run before one with a draft model', () => {
    const repo = UNSEEN_CORPUS[0]!;
    const run = (id: string, gpu: BenchmarkRecord['hardware']['gpu'], decode: number, speculative?: { method: string }): BenchmarkRecord => ({
      id, modelId: 'example-coder-14b', repo: repo.repo, quantization: 'Q4_K_M', hardware: { gpu, os: { family: 'linux' } },
      runtime: { engine: 'llama-cpp', version: 'b13407', backend: gpu.vendor === 'amd' ? 'rocm' : 'cuda', execution: 'native', ...(speculative ? { speculative } : {}) },
      context: { configuredTokens: 32768, servedTokens: 32768 }, outcome: { status: 'success', failureKind: 'none', summary: 'Answered.' }, workload: { method: 'test' },
      metrics: { measurements: [{ promptTokens: 1500, decodeTokPerSec: decode }] },
      provenance: { evidenceTier: 'first-party-local', measuredOnThisPc: false, confidence: 'high', sourceName: 'Own benchmark', recordedAt: '2026-12-20', reproducible: true },
    });
    const r9700 = { name: 'AMD Radeon AI PRO R9700', vendor: 'amd' as const, deviceId: '7551', vramGiB: 32, count: 1 }, pro6000 = { name: 'NVIDIA RTX PRO 6000 Blackwell Server Edition', vendor: 'nvidia' as const, deviceId: '2bb5', vramGiB: 96, count: 1 };
    const records = [run('nv-mtp', pro6000, 300, { method: 'mtp' }), run('nv', pro6000, 130), run('amd-mtp', r9700, 90, { method: 'mtp' }), run('amd', r9700, 50)];
    const matched = (gpuId: string, list = records) => analyzeHuggingFaceRepo(repo, WORKSTATION_HW, list, { gpuId, requestedQuantization: 'Q4_K_M' }).performance;
    expect(matched('7551')).toMatchObject({ status: 'comparable-hardware', matchedRecordId: 'amd' });
    const other = WORKSTATION_HW.gpus.find((g) => g.vendor === 'nvidia')!;
    expect(matched(other.deviceId!)).toMatchObject({ status: 'comparable-hardware', matchedRecordId: 'nv' });
    expect(matched(other.deviceId!, records.slice(2))).toMatchObject({ matchedRecordId: 'amd' });

    // another build of the model speaks only when this one never ran, and says which build it was
    const q8 = (gpuId: string, list: BenchmarkRecord[]) => analyzeHuggingFaceRepo(repo, WORKSTATION_HW, list, { gpuId, requestedQuantization: 'Q8_0' });
    expect(q8('7551', records)).toMatchObject({ evidenceLevel: 3, performance: { status: 'comparable-hardware', matchedRecordId: 'amd' } });
    expect(JSON.stringify(q8('7551', records))).toContain('quantization (Q4_K_M vs Q8_0)');
    // on the same card, the build nearest in size
    expect(q8('7551', [run('amd', r9700, 50), { ...run('amd-q6', r9700, 40), quantization: 'Q6_K' }]).performance.matchedRecordId).toBe('amd-q6');
    expect(q8('7551', [...records, { ...run('nv-q8', pro6000, 80), quantization: 'Q8_0' }]).performance.matchedRecordId).toBe('nv-q8');
    // a failure of another build says nothing about this one
    const failed: BenchmarkRecord = { ...run('oom', r9700, 1), outcome: { status: 'oom', failureKind: 'none', summary: 'Out of memory.' } };
    expect(q8('7551', [failed]).evidenceLevel).toBe(4);
  });

  it('names a server-format build by its scheme, not by the tool that wrote it, so its runs are found', () => {
    const label = (repo: string, quant_method?: string) => analyzeHuggingFaceRepo({
      repo, sha: SHA('c'), pipelineTag: 'text-generation', libraryName: 'transformers', siblings: [{ path: 'model.safetensors', bytes: 9 * GIB }],
      transformersConfig: { ...(quant_method ? { quantization_config: { quant_method } } : {}) }, safetensors: { total: 14e9, parameters: { BF16: 14e9 } },
    } as HfRepoInspection, WORKSTATION_HW).recommendedQuantization;
    expect(label('nvidia/Qwen3-32B-NVFP4', 'modelopt')).toBe('NVFP4');
    expect(label('RedHatAI/Qwen3.5-9B-FP8-dynamic', 'compressed-tensors')).toBe('FP8');
    expect(label('someone/Model-AWQ', 'awq')).toBe('AWQ');
    expect(label('someone/Model-14B', 'modelopt')).toBe('MODELOPT'); // no scheme named: what the file says
    expect(label('someone/Model-FP8-notes')).toBe('BF16'); // not stated as quantized: the name alone decides nothing
  });

  it('H2: never classifies discrete AMD 24 GiB on 32 GB RAM or Intel Mac discrete AMD as unified memory', () => {
    const rx7900xtx32gb: HardwareProfile = {
      at: '2026-11-23T11:00:00Z',
      tookMs: 10,
      platform: 'linux',
      gpus: [{
        id: '1002-744c-0',
        name: 'AMD Radeon RX 7900 XTX',
        vendor: 'amd',
        vendorId: '1002',
        deviceId: '744c',
        driver: '25.1',
        integrated: { value: false, source: 'vulkaninfo' },
        dedicatedTotalBytes: { value: 24 * GIB, source: 'dxgi-registry' },
        dedicatedUsedBytes: { value: 0.5 * GIB, source: 'gpu-counters' },
        dedicatedFreeBytes: { value: 23.5 * GIB, source: 'gpu-counters' },
      }],
      left: [],
      memory: { totalBytes: { value: 32 * GIB, source: 'node-os' }, freeBytes: { value: 26 * GIB, source: 'node-os' } },
      routes: [],
      sources: [],
      notes: [],
    };
    const intelMacDiscrete: HardwareProfile = {
      ...rx7900xtx32gb,
      platform: 'darwin',
      gpus: [{
        ...rx7900xtx32gb.gpus[0]!,
        id: '1002-731f-0',
        name: 'AMD Radeon Pro W5700X',
        dedicatedTotalBytes: { value: 16 * GIB, source: 'cim' },
        dedicatedFreeBytes: { value: 15 * GIB, source: 'gpu-counters' },
      }],
      memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 50 * GIB, source: 'node-os' } },
    };
    const model28g: HfRepoInspection = {
      repo: 'org/Model-28G-GGUF',
      sha: SHA('7'),
      pipelineTag: 'text-generation',
      libraryName: 'gguf',
      siblings: [{ path: 'Model-28G-Q4_K_M.gguf', bytes: Math.round(28 * GIB) }],
      ggufHeader: { version: 3, name: 'Model-28G', sizeLabel: '48B', quantization: 'Q4_K_M', quantSource: 'header', tensorCount: 400, headerBytes: 1024, splitCount: null, kind: 'model', architecture: 'llama', layers: 48, kvHeads: 8, keyLength: 128, valueLength: 128, contextLength: 32768, parameters: 48_000_000_000, notes: [] },
    };
    const rxRes = analyzeHuggingFaceRepo(model28g, rx7900xtx32gb, [], { requestedContextTokens: 8192 });
    expect(rxRes.targetGpu?.unifiedMemory).toBeFalsy();
    expect(rxRes.hardwareFit.status).toBe('cpu-offload');

    const macRes = analyzeHuggingFaceRepo(model28g, intelMacDiscrete, [], { requestedContextTokens: 8192 });
    expect(macRes.targetGpu?.unifiedMemory).toBeFalsy();
    expect(macRes.hardwareFit.status).toBe('cpu-offload');

    // N4: Strix Halo on Windows with no vulkaninfo (hardware.ts inferred integrated=false from dxgi-registry memory size) MUST still be detected as UMA!
    const strixHaloNoVulkanInfo: HardwareProfile = {
      ...rx7900xtx32gb,
      platform: 'win32',
      gpus: [{
        id: '1002-1586-0',
        name: 'AMD Radeon 8060S Graphics',
        vendor: 'amd',
        vendorId: '1002',
        deviceId: '1586',
        driver: '32.0',
        integrated: { value: false, source: 'dxgi-registry', note: 'Inferred from its dedicated memory.' },
        dedicatedTotalBytes: { value: 96 * GIB, source: 'dxgi-registry' },
        dedicatedUsedBytes: { value: 2 * GIB, source: 'gpu-counters' },
        dedicatedFreeBytes: { value: 94 * GIB, source: 'gpu-counters' },
      }],
      memory: { totalBytes: { value: 128 * GIB, source: 'node-os' }, freeBytes: { value: 110 * GIB, source: 'node-os' } },
    };
    const huge110g: HfRepoInspection = {
      ...model28g,
      repo: 'org/Huge-110G-GGUF',
      siblings: [{ path: 'Huge-110G-Q4_K_M.gguf', bytes: Math.round(110 * GIB) }],
    };
    const shRes = analyzeHuggingFaceRepo(huge110g, strixHaloNoVulkanInfo, [], { requestedContextTokens: 8192 });
    expect(shRes.targetGpu?.unifiedMemory).toBe(true);
    expect(shRes.hardwareFit.status).toBe('exceeds-resources');
  });

  it('M3: a recorded failure never produces verified-working/benchmark-available or stamps L1/L2 on context windows (even with multi-gpu-split)', () => {
    const dualSame: HardwareProfile = {
      at: '2026-11-23T11:00:00Z',
      tookMs: 10,
      platform: 'linux',
      gpus: [
        { id: 'g0', name: 'AMD Radeon RX 7900 XTX', vendor: 'amd', vendorId: '1002', deviceId: '744c', driver: null, integrated: { value: false, source: 'vulkaninfo' }, dedicatedTotalBytes: { value: 24 * GIB, source: 'dxgi-registry' }, dedicatedFreeBytes: { value: 23.5 * GIB, source: 'gpu-counters' }, dedicatedUsedBytes: { value: 0.5 * GIB, source: 'gpu-counters' } },
        { id: 'g1', name: 'AMD Radeon RX 7900 XTX', vendor: 'amd', vendorId: '1002', deviceId: '744c', driver: null, integrated: { value: false, source: 'vulkaninfo' }, dedicatedTotalBytes: { value: 24 * GIB, source: 'dxgi-registry' }, dedicatedFreeBytes: { value: 23.5 * GIB, source: 'gpu-counters' }, dedicatedUsedBytes: { value: 0.5 * GIB, source: 'gpu-counters' } },
      ],
      left: [],
      memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 52 * GIB, source: 'node-os' } },
      routes: [],
      sources: [],
      notes: [],
    };
    const model35g: HfRepoInspection = {
      repo: 'org/Big-70B-GGUF',
      sha: SHA('9'),
      pipelineTag: 'text-generation',
      libraryName: 'gguf',
      siblings: [{ path: 'Big-70B-Q4_K_M.gguf', bytes: Math.round(35 * GIB) }],
      ggufHeader: { version: 3, name: 'Big-70B', sizeLabel: '70B', quantization: 'Q4_K_M', quantSource: 'header', tensorCount: 700, headerBytes: 1024, splitCount: null, kind: 'model', architecture: 'llama', layers: 80, kvHeads: 8, keyLength: 128, valueLength: 128, contextLength: 32768, parameters: 70_000_000_000, notes: [] },
    };
    const singleCardOom: BenchmarkRecord = {
      id: 'oom-single-card',
      modelId: 'big-70b',
      repo: 'org/Big-70B-GGUF',
      quantization: 'Q4_K_M',
      hardware: { gpu: { name: 'AMD Radeon RX 7900 XTX', vendor: 'amd', deviceId: '744c', vramGiB: 24, count: 1 }, os: { family: 'linux' } },
      runtime: { engine: 'llama-cpp', version: 'b5000', backend: 'vulkan', execution: 'native', gpuLayers: 99, kvCacheType: 'f16', flashAttention: 'on', concurrentRequests: 1 },
      context: { configuredTokens: 8192, servedTokens: 8192 },
      outcome: { status: 'oom', failureKind: 'vram-oom', summary: 'OOM on single 24 GiB card.' },
      workload: { method: 'llama-bench' },
      metrics: { measurements: [] },
      provenance: { evidenceTier: 'published-benchmark', confidence: 'high', sourceName: 'Single-card OOM test', sourceUrl: 'https://example.com/oom-report', recordedAt: '2026-11-23', reproducible: true },
    };
    const res = analyzeHuggingFaceRepo(model35g, dualSame, [singleCardOom], { requestedQuantization: 'Q4_K_M', requestedContextTokens: 8192, requestedBackend: 'vulkan' });
    expect(res.evidenceLevel).toBe(4);
    expect(res.summaryStatus).not.toBe('verified-working');
    expect(res.summaryStatus).not.toBe('benchmark-available');
    expect(res.performance.status).toBe('unknown');
    expect(res.contextAssessments.every((w) => w.evidenceLevel !== 1 && w.evidenceLevel !== 2)).toBe(true);
  });

  it('deduplicates multi-format exports, Diffusers dual layouts, pure SSM architectures, and standalone PyTorch .pth models', () => {
    // Dual-format + original/ export (like Llama-3.1-8B-Instruct)
    const dualExport = analyzeHuggingFaceRepo({
      repo: 'org/Llama-Like-8B', sha: SHA('a'), pipelineTag: 'text-generation', libraryName: 'transformers',
      siblings: [
        { path: 'model-00001-of-00002.safetensors', bytes: Math.round(7.5 * GIB) },
        { path: 'model-00002-of-00002.safetensors', bytes: Math.round(7.5 * GIB) },
        { path: 'original/consolidated.00.pth', bytes: Math.round(15.0 * GIB) },
        { path: 'onnx/model.onnx', bytes: Math.round(15.0 * GIB) },
      ],
      transformersConfig: { model_type: 'llama', num_hidden_layers: 32, num_attention_heads: 32, num_key_value_heads: 8, hidden_size: 4096, max_position_embeddings: 131072 },
    }, WORKSTATION_HW, [], { gpuId: '7551' });
    expect(dualExport.hardwareFit.weightsGiB).toBe(15);

    // Diffusers repo shipping root single-file checkpoint + fp32/fp16 component copies (like SDXL)
    const sdxlLike = analyzeHuggingFaceRepo({
      repo: 'org/SDXL-Like', sha: SHA('b'), pipelineTag: 'text-to-image', libraryName: 'diffusers',
      siblings: [
        { path: 'sdxl_base.safetensors', bytes: Math.round(6.5 * GIB) },
        { path: 'unet/diffusion_pytorch_model.safetensors', bytes: Math.round(10.0 * GIB) },
        { path: 'unet/diffusion_pytorch_model.fp16.safetensors', bytes: Math.round(5.0 * GIB) },
        { path: 'unet/diffusion_pytorch_model.bin', bytes: Math.round(10.0 * GIB) },
        { path: 'vae/diffusion_pytorch_model.safetensors', bytes: Math.round(0.32 * GIB) },
        { path: 'vae/diffusion_pytorch_model.fp16.safetensors', bytes: Math.round(0.16 * GIB) },
      ],
      modelIndex: { _class_name: 'StableDiffusionXLPipeline', components: ['unet', 'vae'] },
    }, WORKSTATION_HW, [], { gpuId: '7551' });
    expect(sdxlLike.architecture).toBe('StableDiffusionXLPipeline');
    expect(sdxlLike.hardwareFit.weightsGiB).toBeCloseTo(5.16, 1);
    expect(sdxlLike.hardwareFit.status).toBe('gpu-resident');

    // Pure State-Space Model (Mamba) with constant recurrent state and dual .safetensors/.bin
    const mamba = analyzeHuggingFaceRepo({
      repo: 'state-spaces/mamba-2.8b-hf', sha: SHA('c'), pipelineTag: 'text-generation', libraryName: 'transformers',
      siblings: [
        { path: 'model.safetensors', bytes: Math.round(5.15 * GIB) },
        { path: 'pytorch_model.bin', bytes: Math.round(5.15 * GIB) },
      ],
      transformersConfig: { model_type: 'mamba', hidden_size: 2560, num_hidden_layers: 64 },
    }, WORKSTATION_HW, [], { gpuId: '7551' });
    expect(mamba.evidenceLevel).toBe(4);
    expect(mamba.hardwareFit.weightsGiB).toBeCloseTo(5.15, 1);
    expect(mamba.hardwareFit.status).toBe('gpu-resident');
    expect(mamba.caveats.some((c) => /state-space/i.test(c))).toBe(true);

    // Standalone PyTorch .pth TTS model (like Kokoro-82M)
    const kokoro = analyzeHuggingFaceRepo({
      repo: 'hexgrad/Kokoro-82M', sha: SHA('d'), pipelineTag: 'text-to-speech',
      siblings: [{ path: 'kokoro-v1_0.pth', bytes: Math.round(0.33 * GIB) }],
    }, WORKSTATION_HW, [], { gpuId: '7551' });
    expect(kokoro.format).toBe('pytorch');
    expect(kokoro.role).toBe('tts-audio');
    expect(kokoro.hardwareFit.status).toBe('gpu-resident');
  });

  it('L4 + N2: checks use_sliding_window before capping KV from config.json sliding_window and scales SWA cells by slot count', () => {
    const baseCfg = { model_type: 'qwen2', num_hidden_layers: 32, num_attention_heads: 32, num_key_value_heads: 8, hidden_size: 4096, max_position_embeddings: 131072, sliding_window: 4096 };
    const baseRepo: HfRepoInspection = {
      repo: 'org/Qwen2-8B-SW', sha: SHA('e'), pipelineTag: 'text-generation', libraryName: 'gguf',
      siblings: [{ path: 'Qwen2-8B-Q4_K_M.gguf', bytes: Math.round(5 * GIB) }],
    };
    const disabled = analyzeHuggingFaceRepo({ ...baseRepo, transformersConfig: { ...baseCfg, use_sliding_window: false } }, WORKSTATION_HW, [], { gpuId: '7551', requestedContextTokens: 131072, contextWindows: [131072] });
    const enabled4Slots = analyzeHuggingFaceRepo({ ...baseRepo, transformersConfig: { ...baseCfg, use_sliding_window: true } }, WORKSTATION_HW, [], { gpuId: '7551', requestedContextTokens: 131072, contextWindows: [131072] });
    const enabled1Slot = analyzeHuggingFaceRepo({ ...baseRepo, transformersConfig: { ...baseCfg, use_sliding_window: true } }, WORKSTATION_HW, [], { gpuId: '7551', requestedContextTokens: 131072, contextWindows: [131072], concurrentRequests: 1 });
    // Full-attention KV at 131K is 16 GiB (+ 5 GiB weights + 1 GiB margin = 22.0 GiB);
    // sliding-window at default 4 slots (4*4096+512 = 16,896 cells) is ~2.06 GiB (~8.1 GiB total); at 1 slot (4,608 cells) is ~0.56 GiB (~6.6 GiB total)
    expect(disabled.contextAssessments[0]!.estimatedVramGiB).toBeGreaterThan(20);
    expect(enabled4Slots.contextAssessments[0]!.estimatedVramGiB).toBeGreaterThan(7.5);
    expect(enabled4Slots.contextAssessments[0]!.estimatedVramGiB).toBeLessThan(9);
    expect(enabled1Slot.contextAssessments[0]!.estimatedVramGiB).toBeLessThan(7);
  });
});
