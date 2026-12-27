import { DEFAULT_MARGIN_BYTES, DEFAULT_SLOTS, DISPLAY_CARD_CAUTION, KV_BYTES, QUANT_BITS, SWA_UBATCH_CELLS, WINDOWS_DISPLAY_RESERVE_CAVEAT, assumedDesktopFor, displayReserveFor, estimateFit, fitCards, gib, windowScratchBytesFor, TIGHT_LABEL, type FitCard, type GpuFact, type HardwareProfile } from './local-hardware.js';
import { isRepoName } from './local-catalog.js';
import { calibrationVerdictFor, planFlashAttention, type CalibrationLoadMode } from './local-calibration-runs.js';
import { hubChoices, revisionProblem } from './local-hub.js';
import { SYSTEM_RESERVE_BYTES, type GgufFacts } from './local-models.js';
import { classifyArchKnowledgeTier, lookupArchitecture, type ArchKnowledgeTier, type ArchMemoryModel, type ArchProfile } from './local-arch-kb.js';
import {
  computeUnifiedMemory,
  gpuMatchesCard,
  headlineMetrics,
  normalizeGpuModel,
  type BenchmarkRecord,
  type CompatibilityStatus,
  type IntelBackend,
  type IntelExecution,
  type IntelRuntimeEngine,
} from './local-intelligence.js';

/**
 * Universal zero-download Hugging Face repository analyzer (Rev 2, 2026-11-23;
 * docs/research/model-intelligence-architecture.md).
 *
 * Designed so Lattice Aspect can evaluate nearly ANY public or gated Hugging Face repository—even one never manually
 * cataloged or benchmarked—using only lightweight metadata (the Hub API listing plus tiny JSON configs or a 1 MiB GGUF
 * header Range read).
 *
 * Strictly separates the five orthogonal dimensions:
 *  1. Evidence Level (Levels 1-5)
 *  2. Runtime & OS Support (plus explicit dependencies)
 *  3. Hardware Fit (plus practical usability vs merely loading)
 *  4. Execution Mode
 *  5. Performance (never fabricated)
 */

const GIB = 1024 ** 3;

export type EvidenceLevel = 1 | 2 | 3 | 4 | 5;
export type EvidenceLevelId =
  | 'level-1-verified-local'
  | 'level-2-matching-published'
  | 'level-3-comparable-hardware'
  | 'level-4-analytical'
  | 'level-5-insufficient';

export const EVIDENCE_LEVEL_LABEL: Readonly<Record<EvidenceLevel, string>> = Object.freeze({
  1: 'Level 1 — Verified locally',
  2: 'Level 2 — Matching published benchmark',
  3: 'Level 3 — Comparable hardware evidence',
  4: 'Level 4 — Analytical compatibility',
  5: 'Level 5 — Insufficient information',
});

export type RepoRole =
  | 'llm'
  | 'multimodal-vlm'
  | 'embedding'
  | 'reranker'
  | 'asr-speech'
  | 'tts-audio'
  | 'image-gen'
  | 'video-gen'
  | 'vision-encoder'
  | 'lora-adapter'
  | 'component-only'
  | 'mlx-apple-only'
  | 'unknown';

export type DistributionFormat =
  | 'gguf'
  | 'safetensors-transformers'
  | 'quantized-vllm'
  | 'exl2'
  | 'mlx'
  | 'diffusers'
  | 'onnx'
  | 'pytorch'
  | 'unknown';

export type RuntimeSupportStatus =
  | 'supported'
  | 'conditional-setup'
  | 'unsupported-os'
  | 'unsupported-arch'
  | 'non-standalone'
  | 'unknown';

export type HardwareFitStatus =
  | 'gpu-resident'
  | 'multi-gpu-split'
  | 'cpu-offload'
  | 'ram-only'
  | 'exceeds-resources'
  | 'gated-uninspectable'
  | 'unknown';

export type ExecutionMode =
  | 'native-gpu'
  | 'native-gpu-offload'
  | 'wsl2-container-gpu'
  | 'native-cpu'
  | 'external-app-workflow'
  | 'not-runnable-standalone';

export type DeploymentState =
  | 'available-after-confirmation'
  | 'requires-setup-first'
  | 'requires-hf-access'
  | 'not-standalone'
  | 'not-supported-on-this-pc';

export interface RepoDependency {
  kind: 'base-model' | 'vision-projector' | 'text-encoder' | 'vae' | 'runtime-app' | 'container-bridge' | 'sdk' | 'hf-access';
  name: string;
  required: boolean;
  detail: string;
}

export interface HfSiblingMeta {
  path: string;
  bytes: number | null;
  sha256?: string | null;
}

/** Tiny config.json subset read without downloading weights. */
export interface HfTransformersConfig {
  model_type?: string;
  architectures?: string[];
  hidden_size?: number;
  num_hidden_layers?: number;
  num_attention_heads?: number;
  num_key_value_heads?: number;
  num_global_key_value_heads?: number;
  head_dim?: number;
  global_head_dim?: number;
  attention_k_eq_v?: boolean;
  num_kv_shared_layers?: number;
  max_position_embeddings?: number;
  sliding_window?: number | null;
  use_sliding_window?: boolean;
  sliding_window_pattern?: number;
  num_local_experts?: number;
  num_experts_per_tok?: number;
  full_attention_interval?: number;
  attn_layer_period?: number;
  kv_lora_rank?: number;
  qk_rope_head_dim?: number;
  hybrid_override_pattern?: string;
  layer_types?: string[];
  quantization_config?: { quant_method?: string; bits?: number };
  vision_config?: Record<string, unknown>;
  text_config?: HfTransformersConfig;
}

/** Tiny adapter_config.json subset (PEFT / LoRA). */
export interface HfAdapterConfig {
  peft_type?: string;
  base_model_name_or_path?: string;
  r?: number;
}

/** Tiny model_index.json subset (Diffusers image/video pipelines). */
export interface HfModelIndex {
  _class_name?: string;
  components?: string[];
}

/** Everything gathered from lightweight Hugging Face metadata without downloading full weights. */
export interface HfRepoInspection {
  repo: string;
  sha?: string | null;
  gated?: false | string;
  licence?: string | null;
  pipelineTag?: string | null;
  libraryName?: string | null;
  tags?: string[];
  baseModel?: string | null;
  siblings: HfSiblingMeta[];
  /** HF's own parsed safetensors summary (from ?expand[]=safetensors). */
  safetensors?: { total?: number; parameters?: Record<string, number> } | null;
  /** HF's own parsed gguf summary (from ?expand[]=gguf). */
  hfGguf?: { total?: number; architecture?: string; contextLength?: number } | null;
  /** Parsed 1 MiB GGUF Range header when available. */
  ggufHeader?: GgufFacts | null;
  /** Optional tiny JSON files fetched at the pinned commit. */
  transformersConfig?: HfTransformersConfig | null;
  adapterConfig?: HfAdapterConfig | null;
  modelIndex?: HfModelIndex | null;
}

export interface ContextWindowAssessment {
  contextTokens: number;
  hardwareFit: HardwareFitStatus;
  practicallyUsable: boolean | null;
  estimatedVramGiB: number | null;
  evidenceLevel: EvidenceLevel;
  label: string;
  /** "Tight, may spill" (TIGHT_LABEL, local-hardware.ts): fits by the estimate on the reserve case with under 0.5 GiB to spare. */
  tight?: true;
}

export interface ModelPageAssessment {
  repo: string;
  sha: string | null;
  cacheKey: string;
  role: RepoRole;
  format: DistributionFormat;
  architecture: string | null;
  /** Canonical architecture family resolved via ARCH_KB, or null when unrecognized. */
  archFamily: string | null;
  archRecognized: boolean;
  /** Five-tier production knowledge taxonomy (benchmark-validated, analytical-supported, specialized-modeling, unknown-experimental, non-standalone). */
  archKnowledgeTier?: ArchKnowledgeTier;
  memoryModel: ArchMemoryModel | null;
  isMoe: boolean;
  totalParameters: number | null;
  activeParameters: number | null;
  gated: false | string;
  licence: string | null;
  targetGpu: { id: string; name: string; vendor: string; vramGiB: number | null; freeVramGiB: number | null; unifiedMemory?: boolean } | null;
  recommendedQuantization: string | null;
  availableQuantizations: string[];
  /** Five strictly separated dimensions. */
  evidenceLevel: EvidenceLevel;
  evidenceLevelId: EvidenceLevelId;
  evidenceSummary: string;
  runtimeSupport: {
    status: RuntimeSupportStatus;
    recommendedEngine: IntelRuntimeEngine | null;
    recommendedBackend: IntelBackend | null;
    summary: string;
    dependencies: RepoDependency[];
  };
  hardwareFit: {
    status: HardwareFitStatus;
    practicallyUsable: boolean | null;
    estimatedVramGiBMin: number | null;
    estimatedVramGiBMax: number | null;
    weightsGiB: number | null;
    summary: string;
    memoryLines: string[];
  };
  executionMode: ExecutionMode;
  performance: {
    status: 'verified' | 'published' | 'comparable-hardware' | 'unknown';
    decodeTokPerSec: number | null;
    prefillTokPerSec: number | null;
    ttftSeconds: number | null;
    summary: string;
    /** Exact BenchmarkRecord.id matched by findProgressiveEvidence (H1: never re-pick by sourceName). */
    matchedRecordId?: string | null;
    measuredPeakVramGiB?: number | null;
    sourceName?: string;
    sourceUrl?: string;
  };
  /** Preserved whenever a verified measurement disagrees with the analytical memory estimate. */
  evidenceDiscrepancy?: {
    verifiedOutcome: string;
    analyticalFit: HardwareFitStatus;
    analyticalEstimateGiB: number | null;
    measuredVramGiB: number | null;
    recordId: string;
    summary: string;
  };
  /** Derived 7-state summary badge for compact tables and cards. */
  summaryStatus: CompatibilityStatus;
  contextAssessments: ContextWindowAssessment[];
  deployment: DeploymentState;
  metadataConflicts: string[];
  missingInformation: string[];
  caveats: string[];
}

export interface AnalyzeRepoOptions {
  gpuId?: string;
  requestedQuantization?: string;
  requestedContextTokens?: number;
  requestedEngine?: IntelRuntimeEngine;
  requestedBackend?: IntelBackend;
  requestedExecution?: IntelExecution;
  flashAttention?: 'on' | 'off' | 'auto';
  /** Micro-batch size (-ub in llama.cpp; default 512). Larger micro-batches increase activation/MoE compute scratch. */
  uBatchSize?: number;
  concurrentRequests?: number;
  loadMode?: CalibrationLoadMode;
  build?: string;
  includeVisionProjector?: boolean;
  /** Allow pooling VRAM across multiple discrete GPUs (homogeneous GPUs pool automatically on overflow; heterogeneous only when true). */
  allowMultiGpuSplit?: boolean;
  contextWindows?: number[];
  kvCacheType?: string;
  /** The llama.cpp build's cached --help read, when the caller has one: flash attention is planned from it
   * (planFlashAttention), as every other estimator surface does, when flashAttention is not given. */
  capabilities?: { flashAttention: boolean } | null;
}

// ---------------------------------------------------------------------------------------------------- URL & cache helpers

/** Parse a direct Hugging Face model URL or bare "owner/repo" into a validated repo id (and optional revision). */
export function parseHfTarget(input: string): { ok: true; repo: string; revision?: string } | { ok: false; reason: string } {
  const trimmed = input.trim();
  if (!trimmed) return { ok: false, reason: 'Enter a Hugging Face repository ID (owner/name) or URL.' };
  if (isRepoName(trimmed)) return { ok: true, repo: trimmed };
  let u: URL;
  try { u = new URL(trimmed); } catch { return { ok: false, reason: 'Not a valid owner/name repository or URL.' }; }
  if (u.protocol !== 'https:') return { ok: false, reason: 'Only https:// URLs are supported.' };
  if (!/^(www\.)?(huggingface\.co|hf\.co)$/i.test(u.hostname)) return { ok: false, reason: 'URL must point to Hugging Face.' };
  const parts = u.pathname.split('/').filter(Boolean);
  if (parts.length < 2) return { ok: false, reason: 'URL does not include an owner/model repository path.' };
  if (parts[0] === 'datasets' || parts[0] === 'spaces') return { ok: false, reason: 'Datasets and Spaces are not runnable model repositories.' };
  const repo = `${parts[0]}/${parts[1]}`;
  if (!isRepoName(repo)) return { ok: false, reason: `Repository name "${repo}" is not valid.` };
  const rawRev = (parts[2] === 'tree' || parts[2] === 'blob' || parts[2] === 'resolve') && parts[3] ? parts[3] : undefined;
  if (rawRev !== undefined) {
    let decoded = rawRev;
    try { decoded = decodeURIComponent(rawRev); } catch { return { ok: false, reason: `Revision "${rawRev}" is not a valid revision.` }; }
    const badRev = revisionProblem(decoded);
    if (badRev) return { ok: false, reason: badRev };
    return { ok: true, repo, revision: decoded.trim() };
  }
  return { ok: true, repo };
}

/** Deterministic cache key bound to an immutable commit hash when known (prevents stale metadata reuse). */
export function revisionCacheKey(repo: string, sha?: string | null): string {
  const normRepo = repo.trim().toLowerCase();
  const normSha = sha && /^[0-9a-f]{40}$/i.test(sha) ? sha.toLowerCase() : 'unpinned';
  return `${normRepo}@${normSha}`;
}

// ---------------------------------------------------------------------------------------------------- classification

const VISION_ENCODER_PIPELINE = new Set(['image-classification', 'zero-shot-image-classification', 'object-detection', 'image-segmentation', 'depth-estimation', 'image-feature-extraction', 'mask-generation']);
const VIDEO_PIPELINE = new Set(['text-to-video', 'image-to-video', 'image-text-to-video']);
const IMAGE_PIPELINE = new Set(['text-to-image', 'image-to-image', 'unconditional-image-generation', 'image-to-3d', 'text-to-3d']);
const EMBED_PIPELINE = new Set(['feature-extraction', 'sentence-similarity', 'token-classification', 'text-classification', 'fill-mask']);
const RERANK_PIPELINE = new Set(['text-ranking']);
const ASR_PIPELINE = new Set(['automatic-speech-recognition', 'audio-classification']);
const TTS_PIPELINE = new Set(['text-to-speech', 'text-to-audio', 'audio-to-audio']);
const VLM_PIPELINE = new Set(['image-text-to-text', 'image-to-text', 'any-to-any', 'visual-question-answering', 'video-text-to-text']);
const LLM_PIPELINE = new Set(['text-generation', 'text2text-generation', 'conversational']);

function detectFormat(i: HfRepoInspection): DistributionFormat {
  const paths = i.siblings.map((s) => s.path.toLowerCase());
  const tags = new Set((i.tags ?? []).map((t) => t.toLowerCase()));
  const lib = (i.libraryName ?? '').toLowerCase();
  const qMethod = i.transformersConfig?.quantization_config?.quant_method?.toLowerCase();
  if (lib === 'mlx' || /^mlx-community\//i.test(i.repo) || (tags.has('mlx') && !paths.some((p) => p.endsWith('.gguf')) && lib !== 'diffusers')) return 'mlx';
  if (i.modelIndex || lib === 'diffusers' || tags.has('diffusers') || paths.some((p) => p === 'model_index.json')) return 'diffusers';
  if (paths.some((p) => p.endsWith('.gguf')) || lib === 'gguf' || tags.has('gguf')) return 'gguf';
  if (tags.has('exl2') || tags.has('exl3') || qMethod === 'exl3' || /exl[23]/i.test(i.repo)) return 'exl2';
  if (qMethod && ['awq', 'gptq', 'fp8', 'mxfp4', 'quark', 'marlin', 'compressed-tensors', 'modelopt'].includes(qMethod)) return 'quantized-vllm';
  if (paths.some((p) => p.endsWith('.safetensors') || p.endsWith('.bin')) || i.safetensors) return 'safetensors-transformers';
  if (paths.some((p) => p.endsWith('.onnx'))) return 'onnx';
  if (paths.some((p) => /\.(pth|pt|ckpt)$/i.test(p) && !/(?:^|\/)readme\.pt$/i.test(p))) return 'pytorch';
  return 'unknown';
}

function detectRole(i: HfRepoInspection, format: DistributionFormat): RepoRole {
  const tags = new Set((i.tags ?? []).map((t) => t.toLowerCase()));
  const lib = (i.libraryName ?? '').toLowerCase();
  const pipe = (i.pipelineTag ?? '').toLowerCase();
  const paths = i.siblings.map((s) => s.path.toLowerCase());
  const basePaths = paths.map((p) => p.slice(p.lastIndexOf('/') + 1));

  // 1. Platform-locked Apple MLX
  if (format === 'mlx') return 'mlx-apple-only';

  // 2. Adapters / LoRAs (non-standalone)
  if (i.adapterConfig || lib === 'peft' || tags.has('peft') || tags.has('lora') || i.transformersConfig?.model_type === 'lora' || paths.some((p) => p === 'adapter_config.json' || p === 'adapter_model.safetensors')) {
    return 'lora-adapter';
  }

  // 3. Component-only repos (only mmproj / imatrix / vae / text_encoder / umt5 / tokenizer / dflash draft, no model weights)
  const weightFiles = basePaths.filter((p) => p.endsWith('.gguf') || p.endsWith('.safetensors') || p.endsWith('.bin') || p.endsWith('.onnx'));
  if (weightFiles.length > 0 && weightFiles.every((p) => /mmproj|imatrix|^vae|text_encoder|clip_|t5xxl|umt5|tokenizer/i.test(p))) {
    return 'component-only';
  }
  if (
    i.ggufHeader?.kind === 'mmproj' ||
    i.ggufHeader?.kind === 'adapter' ||
    i.ggufHeader?.architecture === 'controlvector' ||
    i.hfGguf?.architecture === 'controlvector' ||
    i.transformersConfig?.model_type === 'latent_upscaler' ||
    (i.transformersConfig?.architectures ?? []).some((a) => /DraftModel$/i.test(a))
  ) {
    return i.ggufHeader?.kind === 'adapter' ? 'lora-adapter' : 'component-only';
  }

  // 4. Architecture-KB category, ComfyUI single-file checkpoints & modality pipelines
  const archNames = i.transformersConfig?.architectures ?? [];
  const kbArch = lookupArchitecture(i.ggufHeader?.architecture ?? i.transformersConfig?.model_type ?? i.transformersConfig?.text_config?.model_type ?? i.hfGguf?.architecture ?? archNames[0] ?? i.modelIndex?._class_name);
  const isComfySingle = lib === 'diffusion-single-file' || tags.has('diffusion-single-file') || tags.has('comfyui') || paths.some((p) => /^(?:split_files\/)?diffusion_models\//i.test(p));
  if (isComfySingle) {
    if (/video|wan|ltx|mochi|cogvideo/i.test(i.repo) || tags.has('text-to-video') || tags.has('image-to-video')) return 'video-gen';
    if (/music|audio/i.test(i.repo)) return 'tts-audio';
    return 'image-gen';
  }
  if (VIDEO_PIPELINE.has(pipe) || kbArch?.category === 'diffusion-video' || /video/i.test(i.modelIndex?._class_name ?? '') || tags.has('text-to-video') || tags.has('image-to-video')) return 'video-gen';
  if (IMAGE_PIPELINE.has(pipe) || kbArch?.category === 'diffusion-image' || format === 'diffusers' || tags.has('text-to-image')) return 'image-gen';
  if (VISION_ENCODER_PIPELINE.has(pipe) || kbArch?.category === 'vision-encoder') return 'vision-encoder';
  if (RERANK_PIPELINE.has(pipe) || tags.has('reranker') || /rerank/i.test(i.repo) || archNames.some((a) => /ForSequenceClassification/i.test(a) && /rerank|bge|jina/i.test(i.repo))) return 'reranker';
  if (EMBED_PIPELINE.has(pipe) || lib === 'sentence-transformers' || tags.has('sentence-transformers') || /embed/i.test(i.repo)) return 'embedding';
  if (ASR_PIPELINE.has(pipe) || kbArch?.category === 'asr-speech' || tags.has('whisper') || tags.has('asr') || tags.has('voxtral') || /whisper|parakeet|asr|voxtral/i.test(i.repo)) return 'asr-speech';
  if (TTS_PIPELINE.has(pipe) || kbArch?.category === 'tts-audio' || kbArch?.category === 'audio-gen' || tags.has('tts') || tags.has('text-to-music') || tags.has('music-generation') || /tts|kokoro|chatterbox|orpheus|drama-3|yue2|musicgen/i.test(i.repo)) return 'tts-audio';
  if (VLM_PIPELINE.has(pipe) || kbArch?.category === 'vlm-multimodal' || !!i.transformersConfig?.vision_config || basePaths.some((p) => /mmproj/i.test(p))) return 'multimodal-vlm';
  if (kbArch?.category === 'encoder-only' && !LLM_PIPELINE.has(pipe)) return 'embedding';
  const kbIsLlm = kbArch?.category === 'dense-transformer' || kbArch?.category === 'moe-transformer' || kbArch?.category === 'mla-moe' || kbArch?.category === 'ssm-pure' || kbArch?.category === 'hybrid-ssm';
  if (
    LLM_PIPELINE.has(pipe)
    || kbIsLlm
    || lib === 'rwkv'
    || tags.has('rwkv')
    || tags.has('mamba2')
    || tags.has('vllm')
    || format === 'gguf'
    || format === 'quantized-vllm'
    || format === 'exl2'
    || !!i.transformersConfig?.num_hidden_layers
    || !!i.transformersConfig?.text_config?.num_hidden_layers
    || archNames.some((a) => /ForCausalLM|ForConditionalGeneration|LMHeadModel/i.test(a))
  ) return 'llm';
  return 'unknown';
}

function estimateBytesPerParam(i: HfRepoInspection): number {
  const qMethod = i.transformersConfig?.quantization_config?.quant_method?.toLowerCase();
  const bits = i.transformersConfig?.quantization_config?.bits;
  if (bits && bits > 0) return bits / 8;
  if (qMethod === 'fp8') return 1;
  if (qMethod === 'mxfp4' || qMethod === 'awq' || qMethod === 'gptq') return 0.55;
  const params = i.safetensors?.parameters;
  if (params && Object.keys(params).length) {
    let totalBytes = 0, totalP = 0;
    for (const [dtype, count] of Object.entries(params)) {
      const d = dtype.toUpperCase();
      const b = d.includes('F32') || d.includes('I32') ? 4 : d.includes('F16') || d.includes('BF16') ? 2 : d.includes('F8') || d.includes('U8') || d.includes('I8') ? 1 : d.includes('4') ? 0.5 : 2;
      totalBytes += count * b;
      totalP += count;
    }
    if (totalP > 0) return totalBytes / totalP;
  }
  return 2; // BF16/FP16 default for unquantized safetensors
}

const ALT_EXPORT_RE = /(?:^|\/)(?:original|onnx|openvino|tensorrt|coreml|flax|tf)\/|flax_model|tf_model|rust_model/i;
const FORMAT_PRIORITY = (p: string): number => (p.endsWith('.safetensors') ? 1 : p.endsWith('.bin') ? 2 : /\.(pt|pth|ckpt)$/i.test(p) ? 3 : 4);

/**
 * Deduplicate alternate weight exports (original/, onnx/, openvino/, dual .safetensors/.bin, fp32+fp16 copies, and
 * Diffusers root single-file checkpoints shipped alongside component subdirectories) so file sums reflect one runnable copy.
 */
function dedupeNonGgufWeights(siblings: readonly HfSiblingMeta[], format: DistributionFormat, modelIndex?: HfModelIndex | null): { files: HfSiblingMeta[]; variantLabel: string | null } {
  const all = siblings.filter((s) => /\.(safetensors|bin|onnx|pt|pth|ckpt)$/i.test(s.path) && !/(?:^|\/)readme\.pt$/i.test(s.path) && s.bytes && s.bytes > 0);
  if (!all.length) return { files: [], variantLabel: null };

  // 1. Exclude alternate-framework/export directories whenever canonical weights exist outside them
  const primary = all.filter((s) => !ALT_EXPORT_RE.test(s.path));
  let pool = primary.length ? primary : all;

  // 2. For Diffusers repos shipping both root checkpoints and component subdirs, count only the pipeline components
  if (format === 'diffusers') {
    const compNames = new Set((modelIndex?.components ?? []).map((c) => c.toLowerCase()));
    if (compNames.size) {
      const inDeclared = pool.filter((s) => {
        const slash = s.path.indexOf('/');
        return slash > 0 && compNames.has(s.path.slice(0, slash).toLowerCase());
      });
      if (inDeclared.length) pool = inDeclared;
    } else {
      const hasCompSubdirs = pool.some((s) => /^(unet|transformer|vae|text_encoder[^/]*)\//i.test(s.path));
      if (hasCompSubdirs) pool = pool.filter((s) => s.path.includes('/'));
    }
  }

  // 3. Per directory, keep one canonical format (.safetensors > .bin > .pt/.pth/.ckpt > .onnx), drop non_ema, and prefer fp16/bf16 when shipped beside unlabelled fp32
  const byDir = new Map<string, HfSiblingMeta[]>();
  for (const s of pool) {
    const slash = s.path.lastIndexOf('/');
    const dir = slash >= 0 ? s.path.slice(0, slash).toLowerCase() : '';
    const list = byDir.get(dir) ?? [];
    list.push(s);
    byDir.set(dir, list);
  }

  const chosen: HfSiblingMeta[] = [];
  let pickedHalfVariant = false;
  for (const list of byDir.values()) {
    const bestPrio = Math.min(...list.map((s) => FORMAT_PRIORITY(s.path.toLowerCase())));
    let sameFmt = list.filter((s) => FORMAT_PRIORITY(s.path.toLowerCase()) === bestPrio);
    const nonEma = sameFmt.filter((s) => !/\.non_ema\b/i.test(s.path));
    if (nonEma.length) sameFmt = nonEma;
    // Exclude Mistral-style consolidated.safetensors duplicate when sharded model-00001-of-*.safetensors exist beside it
    if (sameFmt.some((s) => /model-\d+-of-\d+\.safetensors$/i.test(s.path))) {
      const noConsol = sameFmt.filter((s) => !/(?:^|\/)consolidated(?:\.\d+)?\.safetensors$/i.test(s.path));
      if (noConsol.length) sameFmt = noConsol;
    }

    const halfFiles = sameFmt.filter((s) => /\.(fp16|bf16)\b/i.test(s.path));
    const defaultFiles = sameFmt.filter((s) => !/\.(fp16|bf16|fp8|fp32)\b/i.test(s.path));
    if (halfFiles.length && defaultFiles.length) {
      chosen.push(...halfFiles);
      pickedHalfVariant = true;
    } else if (defaultFiles.length) {
      chosen.push(...defaultFiles);
    } else {
      chosen.push(...sameFmt);
    }
  }
  return { files: chosen, variantLabel: pickedHalfVariant ? 'FP16' : null };
}

/** Tools that write many schemes: their name says nothing about the build, so the repository's own name is asked first. */
const QUANT_TOOLS = new Set(['modelopt', 'compressed-tensors', 'quark']);
/** The scheme a server-format repository is stored in (NVFP4, FP8, AWQ), as benchmark records name it. */
function serverQuantLabel(i: HfRepoInspection): string | null {
  const method = i.transformersConfig?.quantization_config?.quant_method;
  if (method && !QUANT_TOOLS.has(method.toLowerCase())) return method.toUpperCase();
  const named = method ? /(?:^|[-_.])(NVFP4|MXFP4|FP8|FP4|INT8|INT4|W8A8|W4A16|AWQ|GPTQ)(?=$|[-_.])/i.exec(i.repo.split('/').pop() ?? '')?.[1] : undefined;
  return named?.toUpperCase() ?? method?.toUpperCase() ?? null;
}

function pickWeightBytes(i: HfRepoInspection, format: DistributionFormat, requestedQuant?: string, gpuFreeBytes?: number | null, estimatedKvBytes?: number | null): { bytes: number | null; quant: string | null; allQuants: string[]; projectorBytes: number; sha256: string | null } {
  const projectorBytes = i.siblings.filter((s) => /mmproj/i.test(s.path) && s.bytes && s.bytes > 0).sort((a, b) => (a.bytes ?? 0) - (b.bytes ?? 0))[0]?.bytes ?? 0;
  if (format === 'gguf') {
    const parsed = hubChoices(i.siblings.map((s) => ({ path: s.path, bytes: s.bytes, sha256: s.sha256 ?? null })));
    const withSize = parsed.choices.filter((c) => c.totalBytes !== null && !/imatrix|^mtp[-_]/i.test(c.files[0]!.path.split('/').pop() ?? ''));
    const allQuants = withSize.map((c) => c.label);
    if (withSize.length) {
      let chosen = requestedQuant
        ? (withSize.find((c) => c.label.toLowerCase() === requestedQuant.toLowerCase())
          ?? withSize.find((c) => quantVariantMatches(c.label, requestedQuant)))
        : undefined;
      if (!chosen) {
        const sound = withSize.filter((c) => { const m = /Q(\d)/i.exec(c.label); return !m || Number(m[1]) >= 4; });
        const pool = sound.length ? sound : withSize;
        if (gpuFreeBytes && gpuFreeBytes > 0) {
          // Reserve actual estimated KV + projector + margin when known, else conservative 25% / 4 GiB headroom
          const reserve = estimatedKvBytes !== null && estimatedKvBytes !== undefined
            ? estimatedKvBytes + projectorBytes + DEFAULT_MARGIN_BYTES
            : Math.min(4 * GIB, gpuFreeBytes * 0.25) + projectorBytes;
          const targetBudget = Math.max(0, gpuFreeBytes - reserve);
          const quantBonus = (label: string, splitCount: number): number => {
            let b = splitCount === 1 ? 0.04 : 0; // Prefer single-file over multi-shard when equal size
            if (/Q4_K_M|Q5_K_M|Q6_K|Q8_0/i.test(label)) b += 0.03;
            else if (/Q4_0|Q4_1/i.test(label)) b -= 0.03;
            return b;
          };
          const fitting = pool.filter((c) => (c.totalBytes ?? Infinity) <= targetBudget).sort((a, b) => {
            const sa = (a.totalBytes ?? 0) * (1 + quantBonus(a.label, a.files.length));
            const sb = (b.totalBytes ?? 0) * (1 + quantBonus(b.label, b.files.length));
            return sb - sa;
          });
          chosen = fitting[0] ?? pool.sort((a, b) => (a.totalBytes ?? Infinity) - (b.totalBytes ?? Infinity))[0];
        } else {
          chosen = pool.find((c) => /Q4_K_M/i.test(c.label)) ?? pool[Math.floor(pool.length / 2)];
        }
      }
      const sha256 = chosen && !chosen.parts && chosen.files.length === 1 ? (chosen.files[0]?.sha256 ?? null) : null;
      return { bytes: chosen?.totalBytes ?? null, quant: chosen?.label ?? null, allQuants, projectorBytes, sha256 };
    }
  }
  const { files: weightSiblings, variantLabel } = dedupeNonGgufWeights(i.siblings, format, i.modelIndex);
  if (weightSiblings.length) {
    const sum = weightSiblings.reduce((acc, s) => acc + (s.bytes ?? 0), 0);
    const qMethod = serverQuantLabel(i) ?? variantLabel ?? (i.safetensors?.parameters ? Object.keys(i.safetensors.parameters)[0] : null);
    return { bytes: sum, quant: qMethod ?? null, allQuants: qMethod ? [qMethod] : [], projectorBytes, sha256: null };
  }
  if (i.safetensors?.total && i.safetensors.total > 0) {
    const bytes = Math.round(i.safetensors.total * estimateBytesPerParam(i));
    const dtype = i.safetensors.parameters ? Object.keys(i.safetensors.parameters)[0] ?? null : null;
    return { bytes, quant: dtype, allQuants: dtype ? [dtype] : [], projectorBytes, sha256: null };
  }
  return { bytes: null, quant: null, allQuants: [], projectorBytes, sha256: null };
}

interface ExtractedArch {
  archName: string | null;
  archProfile: ArchProfile | null;
  archFamily: string | null;
  memoryModel: ArchMemoryModel | null;
  isMoe: boolean;
  isSsm: boolean;
  totalParams: number | null;
  activeParams: number | null;
  nativeContext: number | null;
  /** Bytes/token (f16 baseline) across full-attention layers. Null when architecture layer facts are missing. */
  kvPerTokenFull: number | null;
  /** Bytes/token (f16 baseline) across sliding-window layers (capped at slidingWindow). */
  kvPerTokenSliding: number;
  allLayersSliding: boolean;
  slidingWindow: number | null;
  queryHeads: number | null;
  conflicts: string[];
  missing: string[];
}

function estimateKvBytes(contextTokens: number, arch: ExtractedArch, kvScale: number, slots = DEFAULT_SLOTS): number | null {
  if (arch.kvPerTokenFull === null) return null;
  const nSlots = Math.max(1, Math.floor(slots));
  const swaCells = arch.slidingWindow && contextTokens > 0 ? Math.min(contextTokens, arch.slidingWindow * nSlots + SWA_UBATCH_CELLS) : 0;
  if (arch.slidingWindow && arch.kvPerTokenSliding > 0) {
    return (contextTokens * arch.kvPerTokenFull + swaCells * arch.kvPerTokenSliding) * kvScale;
  }
  if (arch.slidingWindow && arch.allLayersSliding) {
    return swaCells * arch.kvPerTokenFull * kvScale;
  }
  return contextTokens * arch.kvPerTokenFull * kvScale;
}

function extractArchAndContext(i: HfRepoInspection): ExtractedArch {
  const conflicts: string[] = [];
  const missing: string[] = [];
  const topCfg = i.transformersConfig;
  const topKb = lookupArchitecture(topCfg?.model_type ?? topCfg?.architectures?.[0]);
  const cfg = topKb?.category === 'vision-encoder' ? topCfg : (topCfg?.text_config ?? topCfg);
  const g = i.ggufHeader;
  const archName = g?.architecture ?? (topKb?.category === 'vision-encoder' ? topCfg?.model_type : undefined) ?? cfg?.model_type ?? i.hfGguf?.architecture ?? cfg?.architectures?.[0] ?? topCfg?.architectures?.[0] ?? i.modelIndex?._class_name ?? null;
  const archProfile = lookupArchitecture(archName) ?? lookupArchitecture(cfg?.architectures?.[0]) ?? topKb;
  const archFamily = archProfile?.family ?? null;
  const memoryModel: ArchMemoryModel | null = archProfile?.memoryModel ?? (cfg?.kv_lora_rank ? 'mla-compressed' : null);

  const hfCtx = i.hfGguf?.contextLength ?? null;
  const ggufCtx = g?.contextLength ?? null;
  const cfgCtx = cfg?.max_position_embeddings ?? null;
  if (hfCtx && cfgCtx && Math.abs(hfCtx - cfgCtx) / Math.max(hfCtx, cfgCtx) > 0.1) {
    conflicts.push(`Conflicting native context lengths: Hugging Face GGUF metadata reports ${hfCtx.toLocaleString('en-US')} tokens, while config.json reports ${cfgCtx.toLocaleString('en-US')} tokens.`);
  }
  if (ggufCtx && cfgCtx && Math.abs(ggufCtx - cfgCtx) / Math.max(ggufCtx, cfgCtx) > 0.1) {
    conflicts.push(`Conflicting native context lengths: GGUF header reports ${ggufCtx.toLocaleString('en-US')} tokens, while config.json reports ${cfgCtx.toLocaleString('en-US')} tokens.`);
  }
  const nativeContext = ggufCtx ?? cfgCtx ?? hfCtx ?? null;

  const isMoe = !!(
    archProfile?.category === 'moe-transformer' ||
    archProfile?.category === 'mla-moe' ||
    (cfg?.num_local_experts && cfg.num_local_experts > 1) ||
    /\bA\d+(?:\.\d+)?B\b|\bMoE\b|\b\d+x\d+B\b/i.test(i.repo) ||
    (archName && /moe|mixtral|deepseek|qwen4exp|gptoss/i.test(archName))
  );
  const isSsm = !!(
    archProfile?.category === 'ssm-pure' ||
    archProfile?.memoryModel === 'ssm-constant' ||
    (archName && /^(mamba|mamba2|rwkv\d*)$/i.test(archName))
  );
  const totalParams = i.safetensors?.total ?? g?.parameters ?? i.hfGguf?.total ?? null;
  let activeParams: number | null = null;
  if (isMoe && totalParams && cfg?.num_local_experts && cfg?.num_experts_per_tok && cfg.num_local_experts > 0) {
    activeParams = Math.round((totalParams * cfg.num_experts_per_tok) / cfg.num_local_experts);
  }

  // L4 + C3: Use explicit GGUF sliding-window metadata first, then config.json sliding_window ONLY when
  // use_sliding_window !== false. Do not assume sliding_window from archProfile defaults when omitted.
  const cfgSlidingWindow = cfg?.use_sliding_window === false ? null : (cfg?.sliding_window ?? null);
  let slidingWindow = g?.sliding?.window ?? cfgSlidingWindow;
  let kvPerTokenFull: number | null = null;
  let kvPerTokenSliding = 0;
  let allLayersSliding = false;

  if (isSsm) {
    // Pure SSM / linear RNN (Mamba, Mamba-2, RWKV v5/v6/v7): constant recurrent state independent of context length (even when config.json sets num_attention_heads for WKV/SSM heads)
    kvPerTokenFull = 0;
  } else if (cfg?.kv_lora_rank && cfg.num_hidden_layers) {
    // DeepSeek / Kimi / GLM-5 Multi-head Latent Attention (MLA): stores compressed latent + RoPE key per attention layer
    let mlaLayers = cfg.num_hidden_layers;
    if (cfg.layer_types?.length) {
      const nonLinear = cfg.layer_types.filter((lt) => !/linear|mamba|conv/i.test(lt)).length;
      if (nonLinear > 0) mlaLayers = nonLinear;
    }
    kvPerTokenFull = mlaLayers * (cfg.kv_lora_rank + (cfg.qk_rope_head_dim ?? 64)) * 2;
  } else if (g?.sliding && g.sliding.window > 0 && g.sliding.slidingLayers > 0) {
    // Exact per-layer sliding-window breakdown from the GGUF header (verified across C2-gemma4-26b-a4b-*)
    const sw = g.sliding;
    slidingWindow = sw.window;
    if (sw.fullLayers > 0) {
      kvPerTokenFull = sw.fullLayers * sw.fullKvHeads * (sw.fullKeyLength + sw.fullValueLength) * 2;
      kvPerTokenSliding = sw.slidingLayers * sw.slidingKvHeads * (sw.slidingKeyLength + sw.slidingValueLength) * 2;
    } else {
      kvPerTokenFull = sw.slidingLayers * sw.slidingKvHeads * (sw.slidingKeyLength + sw.slidingValueLength) * 2;
      allLayersSliding = true;
    }
  } else if (g?.layers && g.kvHeads && g.keyLength && g.valueLength && !(g.notes.some((n) => /differ by layer/i.test(n)) && cfg?.layer_types?.length && cfg.num_hidden_layers && (cfg.head_dim || (cfg.hidden_size && cfg.num_attention_heads)))) {
    // Note: server/local/gguf.ts already spreads full_attention_interval and per-layer head_count_kv arrays across g.layers!
    // Never divide by defaultFullAttentionRatio a second time when gguf.ts has already reduced g.kvHeads.
    const alreadyReduced = g.notes.some((n) => /every \d+th layer|differ by layer/i.test(n));
    const perLayer = g.kvHeads * (g.keyLength + g.valueLength) * 2;
    if (!alreadyReduced && archProfile?.memoryModel === 'hybrid-interval' && archProfile.defaultFullAttentionRatio) {
      kvPerTokenFull = Math.max(1, Math.round(g.layers * archProfile.defaultFullAttentionRatio)) * perLayer;
    } else if (slidingWindow && archProfile?.memoryModel === 'sliding-window' && archProfile.defaultFullAttentionRatio) {
      const fullL = Math.max(1, Math.round(g.layers * archProfile.defaultFullAttentionRatio));
      kvPerTokenFull = fullL * perLayer;
      kvPerTokenSliding = Math.max(0, g.layers - fullL) * perLayer;
    } else {
      kvPerTokenFull = g.layers * perLayer;
      allLayersSliding = !!slidingWindow;
    }
  } else if (cfg?.num_hidden_layers && ((cfg.num_attention_heads && cfg.hidden_size) || (cfg.head_dim && (cfg.num_key_value_heads || cfg.num_attention_heads || cfg.hidden_size)))) {
    const inferredHeads = cfg.num_attention_heads ?? (cfg.hidden_size && cfg.head_dim ? Math.floor(cfg.hidden_size / cfg.head_dim) : null);
    const kvHeads = cfg.num_key_value_heads ?? inferredHeads!;
    const headDim = cfg.head_dim ?? Math.floor(cfg.hidden_size! / cfg.num_attention_heads!);
    const globalKvHeads = cfg.num_global_key_value_heads ?? kvHeads;
    const globalHeadDim = cfg.global_head_dim ?? headDim;
    // attention_k_eq_v ties K and V into one shared tensor on global attention layers (halving global KV storage)
    const globalKvTensors = cfg.attention_k_eq_v ? 1 : 2;
    const perSlidingLayer = kvHeads * (headDim * 2) * 2;
    const perGlobalLayer = globalKvHeads * (globalHeadDim * globalKvTensors) * 2;
    // KV-shared architectures (e.g. Gemma 4 E2B/E4B, YOCO, CLA) reuse earlier layers' KV caches across the top num_kv_shared_layers
    const uniqueLayers = cfg.num_kv_shared_layers && cfg.num_kv_shared_layers < cfg.num_hidden_layers
      ? cfg.num_hidden_layers - cfg.num_kv_shared_layers
      : cfg.num_hidden_layers;
    if (cfg.layer_types?.length) {
      const activeLayerTypes = cfg.layer_types.slice(0, uniqueLayers);
      let fullL = 0;
      let slideL = 0;
      for (const lt of activeLayerTypes) {
        if (/sliding/i.test(lt)) slideL += 1;
        else if (/full_attention|indexed_attention|^attention$/i.test(lt)) fullL += 1;
      }
      if (fullL > 0 || slideL > 0) {
        kvPerTokenFull = fullL * perGlobalLayer;
        kvPerTokenSliding = slideL * perSlidingLayer;
      } else {
        kvPerTokenFull = uniqueLayers * perGlobalLayer;
      }
    } else if (cfg.hybrid_override_pattern) {
      const attnLayers = [...cfg.hybrid_override_pattern.slice(0, uniqueLayers)].filter((ch) => ch === '*').length;
      kvPerTokenFull = Math.max(1, attnLayers) * perGlobalLayer;
    } else if ((cfg.full_attention_interval && cfg.full_attention_interval > 1) || (cfg.attn_layer_period && cfg.attn_layer_period > 1)) {
      const interval = cfg.full_attention_interval ?? cfg.attn_layer_period ?? 1;
      kvPerTokenFull = Math.max(1, Math.floor(uniqueLayers / interval)) * perGlobalLayer;
    } else if (archProfile?.memoryModel === 'hybrid-interval' && archProfile.defaultFullAttentionRatio) {
      kvPerTokenFull = Math.max(1, Math.round(uniqueLayers * archProfile.defaultFullAttentionRatio)) * perGlobalLayer;
    } else if (slidingWindow && (cfg.sliding_window_pattern || archProfile?.defaultFullAttentionRatio)) {
      const ratio = cfg.sliding_window_pattern && cfg.sliding_window_pattern > 1 ? 1 / cfg.sliding_window_pattern : (archProfile?.defaultFullAttentionRatio ?? 1);
      const fullL = Math.max(1, Math.round(uniqueLayers * ratio));
      kvPerTokenFull = fullL * perGlobalLayer;
      kvPerTokenSliding = Math.max(0, uniqueLayers - fullL) * perSlidingLayer;
    } else {
      kvPerTokenFull = uniqueLayers * perGlobalLayer;
      allLayersSliding = !!slidingWindow;
    }
  } else if (isSsm || archProfile?.memoryModel === 'fixed-encoder') {
    kvPerTokenFull = 0; // Pure SSMs use constant recurrent state; encoder-only models have no autoregressive KV cache
  }
  const queryHeads = cfg?.num_attention_heads
    ?? (cfg?.hidden_size && cfg?.head_dim ? Math.floor(cfg.hidden_size / cfg.head_dim) : null)
    ?? (g?.layers && g.kvHeads ? (g.layers >= 48 ? Math.max(32, Math.round(g.kvHeads * 8)) : Math.max(16, Math.round(g.kvHeads * 4))) : null);
  return { archName, archProfile, archFamily, memoryModel, isMoe, isSsm, totalParams, activeParams, nativeContext, kvPerTokenFull, kvPerTokenSliding, allLayersSliding, slidingWindow, queryHeads, conflicts, missing };
}

export function quantVariantMatches(a: string, b: string): boolean {
  const na = a.split('·')[0]!.trim().toLowerCase();
  const nb = b.split('·')[0]!.trim().toLowerCase();
  return na === nb || na.startsWith(`${nb}-`) || nb.startsWith(`${na}-`);
}

/** Bits a weight, read from a build's name (Q4_K_M 4, FP8 8, BF16 16); null when it names none. */
const bitsOf = (quant: string | null | undefined): number | null => { const m = /\d+/.exec(quant ?? ''); return m ? Number(m[0]) : null; };

/**
 * Detect whether a GPU shares a unified memory pool with system RAM (Apple Silicon, AMD Strix Halo / APUs, integrated GPUs).
 * H2 + N4: Discrete cards whose integrated === false was actually read (vulkaninfo, nvidia-smi, or NVIDIA rule) are NEVER
 * treated as UMA. When integrated === false was merely inferred from memory size (e.g. Windows DXGI on Strix Halo without
 * vulkaninfo), allow the known UMA hardware name list to identify unified-memory APUs before falling back to discrete.
 */
export function isUnifiedMemoryGpu(card: GpuFact | undefined, _hardware?: HardwareProfile | null): boolean {
  if (!card) return false;
  if (card.integrated.value === true) return true;
  const trustedDiscrete = card.integrated.value === false && (
    card.integrated.source === 'vulkaninfo'
    || card.integrated.source === 'nvidia-smi'
    || (card.integrated.source === 'name' && card.vendor === 'nvidia')
  );
  if (trustedDiscrete) return false;
  if (/strix\s*halo|ryzen\s*ai\s*max|radeon\s*80[56]0s|apple\s*m[1-9]|jetson|grace\s*hopper|gb10|dgx\s*spark/i.test(card.name)) return true;
  return false;
}

interface ProgressiveRuntimeTarget {
  engine: IntelRuntimeEngine | null;
  backend: IntelBackend | null;
  execution: IntelExecution | null;
  flashAttention?: 'on' | 'off' | 'auto';
  ubatchSize?: number;
  concurrentRequests?: number;
  includeVisionProjector?: boolean;
}

function findProgressiveEvidence(
  repo: string,
  quant: string | null,
  card: GpuFact | undefined,
  requestedCtx: number,
  benchmarks: readonly BenchmarkRecord[],
  platform?: HardwareProfile['platform'],
  requestedKvType = 'f16',
  runtimeTarget?: ProgressiveRuntimeTarget,
): { level: EvidenceLevel; record: BenchmarkRecord | null; verifiedFailure: BenchmarkRecord | null; note: string } {
  const sameRepo = benchmarks.filter((b) => b.repo && b.repo.toLowerCase() === repo.toLowerCase());
  const repoMatches = sameRepo.filter((b) => !quant || !b.quantization || quantVariantMatches(b.quantization, quant));
  if (!sameRepo.length) return { level: 4, record: null, verifiedFailure: null, note: 'No benchmark record exists yet for this repository; using architecture and memory analysis.' };

  const exactCard = (b: BenchmarkRecord) => !!card && gpuMatchesCard(b.hardware.gpu, card);
  // M2: unknown OS never passes as an exact OS match for Level 1/2
  const osMatches = (b: BenchmarkRecord) => !platform || (
    b.hardware.os.family !== 'unknown' && (
      (platform === 'win32' && b.hardware.os.family === 'windows')
      || (platform === 'linux' && b.hardware.os.family === 'linux')
      || (platform === 'darwin' && b.hardware.os.family === 'macos')
    )
  );
  const engineMatches = (b: BenchmarkRecord) => !runtimeTarget?.engine || b.runtime.engine === runtimeTarget.engine;
  const backendMatches = (b: BenchmarkRecord) => !runtimeTarget?.backend || b.runtime.backend === runtimeTarget.backend;
  const executionMatches = (b: BenchmarkRecord) => !runtimeTarget?.execution || b.runtime.execution === runtimeTarget.execution;
  const flashAttentionMatches = (b: BenchmarkRecord) => {
    const reqFa = runtimeTarget?.flashAttention;
    if (!reqFa || reqFa === 'auto') return true;
    const benchFa = b.runtime.flashAttention;
    if (!benchFa || benchFa === 'auto') return reqFa !== 'off';
    return benchFa === reqFa;
  };
  const reqSlots = runtimeTarget?.concurrentRequests ?? 1;
  const concurrencyCovers = (b: BenchmarkRecord) => (b.runtime.concurrentRequests ?? 1) >= reqSlots;
  const visionCovers = (b: BenchmarkRecord) => !runtimeTarget?.includeVisionProjector || b.outcome.visionVerified === true;
  const reqUb = runtimeTarget?.ubatchSize;
  const ubatchCoversSuccess = (b: BenchmarkRecord) => !reqUb || !b.runtime.ubatchSize || b.runtime.ubatchSize >= reqUb;
  const ubatchCoversFailure = (b: BenchmarkRecord) => !reqUb || !b.runtime.ubatchSize || b.runtime.ubatchSize <= reqUb;

  const reqKvBytes = KV_BYTES[requestedKvType.toLowerCase()] ?? 2;
  const benchKvBytes = (b: BenchmarkRecord) => KV_BYTES[(b.runtime.kvCacheType ?? 'f16').toLowerCase()] ?? 2;
  const coversCtx = (b: BenchmarkRecord) => (b.context.servedTokens ?? b.context.configuredTokens) >= requestedCtx;
  const coversKv = (b: BenchmarkRecord) => benchKvBytes(b) >= reqKvBytes;

  const exactRuntime = (b: BenchmarkRecord) =>
    exactCard(b) && osMatches(b) && engineMatches(b) && backendMatches(b) && executionMatches(b);

  // Check exact-matching verified local/published failure (spill/OOM at <= requested context/KV/ubatch, or backend runtime-failure/incompatible)
  const verifiedFailure = repoMatches.find((b) =>
    exactRuntime(b) && (
      ((b.outcome.status === 'spilled' || b.outcome.status === 'oom') &&
        (b.context.servedTokens ?? b.context.configuredTokens) <= requestedCtx &&
        benchKvBytes(b) <= reqKvBytes &&
        ubatchCoversFailure(b))
      || b.outcome.status === 'runtime-failure'
      || b.outcome.status === 'incompatible'
    ),
  ) ?? null;

  const exactSuccessMatch = (b: BenchmarkRecord) =>
    exactRuntime(b) &&
    b.outcome.status === 'success' &&
    coversCtx(b) &&
    coversKv(b) &&
    flashAttentionMatches(b) &&
    ubatchCoversSuccess(b) &&
    concurrencyCovers(b) &&
    visionCovers(b) &&
    b.metrics.measurements.length > 0;

  // M2: Level 1 requires explicit measuredOnThisPc === true; shipped/external runs max out at Level 2 ("same card elsewhere")
  const l1 = repoMatches.find((b) => b.provenance.evidenceTier === 'first-party-local' && b.provenance.measuredOnThisPc === true && exactSuccessMatch(b));
  if (l1) return { level: 1, record: l1, verifiedFailure, note: `Verified locally on this PC (${card!.name}, ${l1.runtime.engine} / ${l1.runtime.backend}) at ${(l1.context.servedTokens ?? l1.context.configuredTokens).toLocaleString('en-US')} tokens.` };

  const sameCard = repoMatches.filter((b) => (b.provenance.evidenceTier === 'first-party-local' || b.provenance.evidenceTier === 'published-benchmark' || b.provenance.evidenceTier === 'community-verified') && exactSuccessMatch(b));
  const l2 = sameCard.find((b) => !b.runtime.speculative) ?? sameCard[0];
  if (l2) return { level: 2, record: l2, verifiedFailure, note: `Measured on the same card elsewhere (${card!.name}, ${l2.runtime.engine} / ${l2.runtime.backend}; ${l2.provenance.sourceName}).` };

  // M3: A recorded failure NEVER returns success level 1 or 2; return level 4 + verifiedFailure (never promoting to verified-working)
  if (verifiedFailure) {
    const isThisPc = verifiedFailure.provenance.evidenceTier === 'first-party-local' && verifiedFailure.provenance.measuredOnThisPc === true;
    const failCtx = verifiedFailure.context.servedTokens ?? verifiedFailure.context.configuredTokens;
    const statusLabel = verifiedFailure.outcome.status === 'spilled'
      ? `spilled to system RAM at ${failCtx.toLocaleString('en-US')} tokens`
      : verifiedFailure.outcome.status === 'oom'
        ? `OOM at ${failCtx.toLocaleString('en-US')} tokens`
        : `${verifiedFailure.outcome.status} (${verifiedFailure.outcome.failureKind})`;
    return {
      level: 4,
      record: null,
      verifiedFailure,
      note: `${isThisPc ? 'Recorded failure on this PC' : `Recorded failure on matching hardware (${verifiedFailure.provenance.sourceName})`} for ${card!.name} (${verifiedFailure.runtime.engine} / ${verifiedFailure.runtime.backend}): ${statusLabel}.`,
    };
  }

  // Level 3: comparable hardware or different engine/backend/runtime configuration (NEVER establishes Level 1/2 compatibility)
  // the closest run speaks for the others: this card, then its maker's, and a plain run before one sped up by a draft model
  const closeness = (b: BenchmarkRecord) => (exactCard(b) ? 4 : card && b.hardware.gpu.vendor === card.vendor ? 2 : 0) + (b.runtime.speculative ? 0 : 1);
  const ran = (b: BenchmarkRecord) => b.outcome.status === 'success' && b.metrics.measurements.length > 0;
  // this build's own runs first; with none, the model's build nearest in size speaks for it, and says which build it was
  const ownRuns = repoMatches.filter(ran);
  const apart = (b: BenchmarkRecord) => Math.abs((bitsOf(b.quantization) ?? 0) - (bitsOf(quant) ?? 0));
  const closer = (b: BenchmarkRecord, than: BenchmarkRecord) => closeness(b) - closeness(than) || apart(than) - apart(b);
  const comparable = (ownRuns.length ? ownRuns : sameRepo.filter(ran)).reduce<BenchmarkRecord | undefined>((best, b) => (!best || closer(b, best) > 0 ? b : best), undefined);
  if (comparable) {
    const sameGpu = exactCard(comparable);
    const served = comparable.context.servedTokens ?? comparable.context.configuredTokens;
    const diffs: string[] = [];
    if (!ownRuns.length) diffs.push(`quantization (${comparable.quantization} vs ${quant})`);
    if (!sameGpu) diffs.push(`hardware (${comparable.hardware.gpu.name})`);
    if (!osMatches(comparable)) diffs.push(`OS (${comparable.hardware.os.family})`);
    if (!engineMatches(comparable)) diffs.push(`engine (${comparable.runtime.engine} vs ${runtimeTarget?.engine})`);
    if (!backendMatches(comparable)) diffs.push(`backend (${comparable.runtime.backend} vs ${runtimeTarget?.backend})`);
    if (!executionMatches(comparable)) diffs.push(`execution (${comparable.runtime.execution} vs ${runtimeTarget?.execution})`);
    if (!coversCtx(comparable)) diffs.push(`context (${served.toLocaleString('en-US')} vs ${requestedCtx.toLocaleString('en-US')})`);
    if (!coversKv(comparable)) diffs.push(`KV cache (${comparable.runtime.kvCacheType ?? 'f16'} vs ${requestedKvType})`);
    if (!flashAttentionMatches(comparable)) diffs.push(`flash-attention (${comparable.runtime.flashAttention ?? 'auto'} vs ${runtimeTarget?.flashAttention})`);
    if (!concurrencyCovers(comparable)) diffs.push(`concurrency (${comparable.runtime.concurrentRequests ?? 1} vs ${reqSlots})`);
    if (!visionCovers(comparable)) diffs.push('vision projector not verified');
    const reason = sameGpu
      ? `Measured on ${comparable.hardware.gpu.name} (${comparable.runtime.engine} / ${comparable.runtime.backend}, ${comparable.hardware.os.family}, ${served.toLocaleString('en-US')} tokens), which differs in ${diffs.join(', ') || 'runtime configuration'}.`
      : `Measured on different hardware (${comparable.hardware.gpu.name}, ${comparable.hardware.gpu.vramGiB} GiB, ${comparable.runtime.engine} / ${comparable.runtime.backend} / ${comparable.hardware.os.family}); your hardware will differ.`;
    return { level: 3, record: comparable, verifiedFailure, note: reason };
  }
  return { level: 4, record: null, verifiedFailure, note: 'No successful throughput benchmark exists; using analytical compatibility.' };
}

/**
 * Evaluate ANY Hugging Face repository (seen or unseen, any modality) against the user's actual hardware profile
 * and Lattice Aspect's benchmark evidence ledger, returning all five orthogonal assessment dimensions.
 */
export function analyzeHuggingFaceRepo(
  inspection: HfRepoInspection,
  hardware: HardwareProfile | null,
  benchmarks: readonly BenchmarkRecord[] = [],
  opts: AnalyzeRepoOptions = {},
): ModelPageAssessment {
  const format = detectFormat(inspection);
  const role = detectRole(inspection, format);
  const sha = inspection.sha && /^[0-9a-f]{40}$/i.test(inspection.sha) ? inspection.sha.toLowerCase() : null;
  const cacheKey = revisionCacheKey(inspection.repo, sha);
  const allCards = hardware ? hardware.gpus : [];
  const discreteCards = allCards.filter((g) => g.integrated.value !== true);
  const sortByFreeDesc = (a: GpuFact, b: GpuFact) => (b.dedicatedFreeBytes.value ?? b.dedicatedTotalBytes.value ?? 0) - (a.dedicatedFreeBytes.value ?? a.dedicatedTotalBytes.value ?? 0);
  const card: GpuFact | undefined = opts.gpuId
    ? allCards.find((g) => g.id === opts.gpuId || g.deviceId?.toLowerCase() === opts.gpuId?.toLowerCase())
    : ([...discreteCards].sort(sortByFreeDesc)[0] ?? [...allCards].filter((g) => (g.dedicatedTotalBytes.value ?? 0) > 0).sort(sortByFreeDesc)[0]);

  const isUma = isUnifiedMemoryGpu(card, hardware);
  const hwFitCards = hardware ? fitCards(hardware) : [];
  const cardFit = card ? hwFitCards.find((c) => c.id === card.id) : undefined;
  const cardTotal = card?.dedicatedTotalBytes.value ?? null;
  const desktopFallback = !isUma && cardFit ? assumedDesktopFor(cardFit) : 0;
  const cardFree = card?.dedicatedFreeBytes.value ?? (cardTotal !== null ? Math.max(0, cardTotal - desktopFallback) : null);
  const cardDrivesDisplay = !isUma && cardFit?.drivesDisplay === true;
  // NVIDIA cards driving a Windows display keep WINDOWS_DISPLAY_RESERVE_BYTES (1.2 GiB, beside the 1.0 GiB margin); others keep 0.
  const displayReserve = !isUma && cardFit ? displayReserveFor(cardFit) : 0;
  const sysTotal = hardware?.memory.totalBytes.value ?? null;
  const sysFree = hardware?.memory.freeBytes.value ?? sysTotal;
  const targetGpu = card ? { id: card.id, name: card.name, vendor: card.vendor, vramGiB: cardTotal !== null ? Number((cardTotal / GIB).toFixed(1)) : null, freeVramGiB: cardFree !== null ? Number((cardFree / GIB).toFixed(1)) : null, ...(isUma ? { unifiedMemory: true } : {}) } : null;
  const uBatchSize = Math.max(64, Math.min(8192, Math.round(opts.uBatchSize ?? 512)));
  // N2: Header-only launches default to DEFAULT_SLOTS (4, llama-server build 12395 auto) for sliding-window KV scaling;
  // progressive benchmark lookup still defaults to 1 unless the caller explicitly asked for higher concurrency.
  const benchSlots = Math.max(1, Math.min(64, Math.round(opts.concurrentRequests ?? 1)));
  const concurrentSlots = Math.max(1, Math.min(64, Math.round(opts.concurrentRequests ?? DEFAULT_SLOTS)));

  const arch = extractArchAndContext(inspection);
  const archMeta = { architecture: arch.archName, archFamily: arch.archFamily, archRecognized: !!arch.archProfile, memoryModel: arch.memoryModel };
  const rawRequestedCtx = opts.requestedContextTokens ?? (role === 'embedding' || role === 'reranker' ? Math.min(arch.nativeContext ?? 8192, 8192) : 131072);
  const requestedCtx = Math.max(256, Math.min(4_194_304, Math.floor(Number.isFinite(rawRequestedCtx) ? rawRequestedCtx : 131072)));
  const kvKeyInit = (opts.kvCacheType ?? 'f16').toLowerCase();
  const kvScaleInit = (KV_BYTES[kvKeyInit] ?? 2) / 2;
  const estInitKv = estimateKvBytes(requestedCtx, arch, kvScaleInit);
  // the quant is chosen against what the window verdict will judge with: the display reserve and, with it, the measured
  // window term (only where the card keeps the reserve)
  // flash attention for matching measured runs: as given, else planned from the build's cached --help (planFlashAttention)
  const plannedFa = opts.flashAttention ?? planFlashAttention({ capabilities: opts.capabilities }).value;
  const quantBudget = cardFree !== null ? Math.max(0, cardFree - displayReserve - (displayReserve > 0 ? windowScratchBytesFor(requestedCtx) : 0)) : null;
  const { bytes: weightBytes, quant, allQuants, projectorBytes, sha256: chosenSha256 } = pickWeightBytes(inspection, format, opts.requestedQuantization, quantBudget, estInitKv);
  const dependencies: RepoDependency[] = [];
  const missingInformation: string[] = [...arch.missing];
  const caveats: string[] = [];
  if (arch.archProfile?.notes) caveats.push(arch.archProfile.notes);

  if (inspection.gated) {
    dependencies.push({ kind: 'hf-access', name: 'Hugging Face gated access', required: true, detail: `Repository is gated (${String(inspection.gated)}). Accept the license on Hugging Face and configure an access token before downloading.` });
  }

  // ---- Non-standalone repositories (LoRA adapters, component-only) ----
  if (role === 'lora-adapter' || role === 'component-only') {
    const baseName = inspection.adapterConfig?.base_model_name_or_path ?? inspection.baseModel ?? 'its required base model';
    dependencies.push({
      kind: role === 'lora-adapter' ? 'base-model' : 'vision-projector',
      name: baseName,
      required: true,
      detail: role === 'lora-adapter' ? `LoRA/PEFT adapter cannot run standalone; pair it with ${baseName}.` : 'This repository holds auxiliary component files only (e.g., vision projector, VAE, text encoder, or imatrix) and cannot run standalone.',
    });
    return {
      repo: inspection.repo, sha, cacheKey, role, format, ...archMeta, archKnowledgeTier: 'non-standalone', isMoe: arch.isMoe,
      totalParameters: arch.totalParams, activeParameters: arch.activeParams, gated: inspection.gated ?? false, licence: inspection.licence ?? null,
      targetGpu, recommendedQuantization: quant, availableQuantizations: allQuants,
      evidenceLevel: 4, evidenceLevelId: 'level-4-analytical', evidenceSummary: 'Metadata inspection identified this repository as a non-standalone component.',
      runtimeSupport: { status: 'non-standalone', recommendedEngine: null, recommendedBackend: null, summary: role === 'lora-adapter' ? `Non-standalone LoRA/PEFT adapter for ${baseName}.` : 'Non-standalone auxiliary component repository.', dependencies },
      hardwareFit: { status: 'unknown', practicallyUsable: null, estimatedVramGiBMin: weightBytes ? Number((weightBytes / GIB).toFixed(2)) : null, estimatedVramGiBMax: weightBytes ? Number((weightBytes / GIB).toFixed(2)) : null, weightsGiB: weightBytes ? Number((weightBytes / GIB).toFixed(2)) : null, summary: 'Memory requirements depend on the base model it is loaded alongside.', memoryLines: weightBytes ? [`Adapter/component file size: ${gib(weightBytes)}.`] : [] },
      executionMode: 'not-runnable-standalone',
      performance: { status: 'unknown', decodeTokPerSec: null, prefillTokPerSec: null, ttftSeconds: null, summary: 'Not applicable: cannot run standalone.' },
      summaryStatus: 'incompatible', contextAssessments: [], deployment: 'not-standalone', metadataConflicts: arch.conflicts, missingInformation, caveats,
    };
  }

  // ---- Platform-locked MLX on non-macOS ----
  if (role === 'mlx-apple-only' && (!hardware || hardware.platform !== 'darwin')) {
    return {
      repo: inspection.repo, sha, cacheKey, role, format, ...archMeta, archKnowledgeTier: classifyArchKnowledgeTier({ archProfile: arch.archProfile }), isMoe: arch.isMoe,
      totalParameters: arch.totalParams, activeParameters: arch.activeParams, gated: inspection.gated ?? false, licence: inspection.licence ?? null,
      targetGpu, recommendedQuantization: quant, availableQuantizations: allQuants,
      evidenceLevel: 4, evidenceLevelId: 'level-4-analytical', evidenceSummary: 'Repository uses Apple MLX format, which requires Apple Silicon (macOS Metal).',
      runtimeSupport: { status: 'unsupported-os', recommendedEngine: null, recommendedBackend: 'metal', summary: 'Unsupported on Windows/Linux: Apple MLX runs only on Apple Silicon macOS. Look for a GGUF or Safetensors version of this model.', dependencies },
      hardwareFit: { status: 'unknown', practicallyUsable: false, estimatedVramGiBMin: null, estimatedVramGiBMax: null, weightsGiB: weightBytes ? Number((weightBytes / GIB).toFixed(1)) : null, summary: 'Cannot run on this OS.', memoryLines: [] },
      executionMode: 'not-runnable-standalone',
      performance: { status: 'unknown', decodeTokPerSec: null, prefillTokPerSec: null, ttftSeconds: null, summary: 'Not runnable on this OS.' },
      summaryStatus: 'incompatible', contextAssessments: [], deployment: 'not-supported-on-this-pc', metadataConflicts: arch.conflicts, missingInformation, caveats,
    };
  }

  // ---- Gated with hidden weight files/metadata (README.md may still be public) ----
  if (inspection.gated && weightBytes === null) {
    missingInformation.push('File sizes and architecture headers are hidden behind Hugging Face gated access.');
    return {
      repo: inspection.repo, sha, cacheKey, role, format, ...archMeta, archKnowledgeTier: classifyArchKnowledgeTier({ archProfile: arch.archProfile }), isMoe: arch.isMoe,
      totalParameters: arch.totalParams, activeParameters: arch.activeParams, gated: inspection.gated, licence: inspection.licence ?? null,
      targetGpu, recommendedQuantization: null, availableQuantizations: [],
      evidenceLevel: 5, evidenceLevelId: 'level-5-insufficient', evidenceSummary: 'Insufficient information: repository is gated and hides weight sizes and config files until access is granted.',
      runtimeSupport: { status: 'conditional-setup', recommendedEngine: format === 'gguf' ? 'llama-cpp' : format === 'diffusers' ? 'comfyui' : 'vllm', recommendedBackend: null, summary: 'Requires Hugging Face license approval and an access token to inspect or download.', dependencies },
      hardwareFit: { status: 'gated-uninspectable', practicallyUsable: null, estimatedVramGiBMin: null, estimatedVramGiBMax: null, weightsGiB: null, summary: 'Cannot verify fit until file sizes are accessible.', memoryLines: [] },
      executionMode: 'not-runnable-standalone',
      performance: { status: 'unknown', decodeTokPerSec: null, prefillTokPerSec: null, ttftSeconds: null, summary: 'No matching benchmark available.' },
      summaryStatus: 'unknown', contextAssessments: [], deployment: 'requires-hf-access', metadataConflicts: arch.conflicts, missingInformation, caveats,
    };
  }

  // ---- Determine runtime support & dependencies by role + format ----
  let runtimeStatus: RuntimeSupportStatus = 'supported';
  let recEngine: IntelRuntimeEngine | null = 'llama-cpp';
  let recBackend: IntelBackend | null = opts.requestedBackend ?? (hardware?.platform === 'darwin' ? 'metal' : card?.vendor === 'nvidia' ? 'vulkan' : card?.vendor === 'amd' ? 'vulkan' : card?.vendor === 'intel' ? 'vulkan' : 'cpu');
  let runtimeSummary = 'Supported natively via llama.cpp.';
  let execMode: ExecutionMode = card ? 'native-gpu' : 'native-cpu';

  if (role === 'mlx-apple-only' && hardware?.platform === 'darwin') {
    recEngine = 'other';
    recBackend = 'metal';
    runtimeStatus = 'supported';
    execMode = 'native-gpu';
    runtimeSummary = 'Supported natively on Apple Silicon macOS via Apple MLX (mlx-lm / Metal unified memory).';
  } else if (role === 'image-gen' || role === 'video-gen') {
    recEngine = 'comfyui';
    recBackend = card?.vendor === 'nvidia' ? 'cuda' : card?.vendor === 'amd' ? 'rocm' : 'cpu';
    runtimeStatus = 'conditional-setup';
    execMode = 'external-app-workflow';
    runtimeSummary = role === 'video-gen' ? 'Runs through Lattice Aspect Image and video (ComfyUI); video generation requires significant VRAM/RAM and often --enable-dynamic-vram --fast-disk.' : 'Runs through Lattice Aspect Image and video (ComfyUI) with its required text encoder and VAE.';
    dependencies.push({ kind: 'runtime-app', name: 'ComfyUI (Image and video module)', required: true, detail: 'Diffusion/flow models run via ComfyUI workflows rather than an LLM server.' });
    if (inspection.modelIndex?.components?.length) {
      for (const comp of inspection.modelIndex.components) {
        if (/text_encoder/i.test(comp)) dependencies.push({ kind: 'text-encoder', name: comp, required: true, detail: 'Required prompt encoder component declared in model_index.json.' });
        if (/^vae$/i.test(comp)) dependencies.push({ kind: 'vae', name: comp, required: true, detail: 'Required VAE component declared in model_index.json.' });
      }
    }
  } else if (role === 'asr-speech' || role === 'tts-audio') {
    recEngine = 'other';
    recBackend = card ? 'vulkan' : 'cpu';
    runtimeStatus = 'conditional-setup';
    execMode = 'external-app-workflow';
    runtimeSummary = role === 'asr-speech' ? 'Speech recognition model: runs via sherpa-onnx / Whisper pipeline rather than an LLM server.' : 'Text-to-speech model: runs via audio.cpp / speech.cpp or dedicated TTS runtime.';
    dependencies.push({ kind: 'runtime-app', name: role === 'asr-speech' ? 'sherpa-onnx / ASR runtime' : 'audio.cpp / speech.cpp TTS runtime', required: true, detail: 'Requires a speech pipeline compatible with this model format.' });
  } else if (role === 'vision-encoder') {
    recEngine = 'other';
    recBackend = card?.vendor === 'nvidia' ? 'cuda' : card?.vendor === 'amd' ? 'rocm' : 'cpu';
    runtimeStatus = 'conditional-setup';
    execMode = 'external-app-workflow';
    runtimeSummary = 'Vision encoder / perception backbone: runs via PyTorch, Transformers, or ONNX Runtime rather than an LLM server.';
    dependencies.push({ kind: 'runtime-app', name: 'PyTorch / Transformers / ONNX Runtime', required: true, detail: 'Vision-only models run inside Python/ONNX inference pipelines rather than an LLM chat server.' });
  } else if (role === 'embedding' || role === 'reranker') {
    if (format === 'gguf') {
      runtimeSummary = `Supported natively via llama.cpp (${role === 'embedding' ? '--embedding' : '--reranking'} mode).`;
    } else {
      recEngine = 'other';
      recBackend = card?.vendor === 'nvidia' ? 'cuda' : card?.vendor === 'amd' ? 'rocm' : 'cpu';
      runtimeStatus = 'conditional-setup';
      execMode = 'external-app-workflow';
      runtimeSummary = `${role === 'embedding' ? 'Embedding' : 'Reranker'} model in ${format} format: runs via ONNX Runtime, sentence-transformers, or WSL2 TEI/vLLM (or use a GGUF conversion for native llama.cpp).`;
      dependencies.push({ kind: 'runtime-app', name: 'ONNX Runtime / sentence-transformers / TEI', required: true, detail: 'Non-GGUF embedding and reranking models require a Python/ONNX/TEI runtime or GGUF conversion.' });
    }
  } else if (format === 'safetensors-transformers' || format === 'quantized-vllm' || format === 'pytorch') {
    recEngine = 'vllm';
    if (hardware?.platform === 'win32') {
      recBackend = card?.vendor === 'amd' ? 'wsl-rocm-docker' : 'wsl-cuda-docker';
      runtimeStatus = 'conditional-setup';
      execMode = 'wsl2-container-gpu';
      runtimeSummary = arch.isSsm
        ? `Pure state-space architecture (${arch.archName}) in Safetensors/PyTorch format: requires an SSM-capable Linux/WSL2 runtime (or a GGUF conversion for llama.cpp).`
        : 'Safetensors/vLLM model: vLLM has no native Windows build and requires WSL2 + Docker Desktop GPU passthrough (or a GGUF conversion for native Windows).';
      dependencies.push({ kind: 'container-bridge', name: 'WSL2 + Docker Desktop GPU bridge', required: true, detail: 'Required to run vLLM or Linux PyTorch runtimes on Windows.' });
    } else if (hardware?.platform === 'darwin') {
      recEngine = 'other';
      recBackend = 'metal';
      runtimeStatus = 'conditional-setup';
      execMode = 'external-app-workflow';
      runtimeSummary = 'Safetensors model on macOS: vLLM has no native Apple Silicon build; use an MLX conversion (mlx-lm) or a GGUF conversion for native llama.cpp Metal.';
      dependencies.push({ kind: 'runtime-app', name: 'Apple MLX (mlx-lm) or GGUF conversion', required: true, detail: 'vLLM requires Linux CUDA/ROCm; Apple Silicon runs Safetensors via MLX or GGUF via llama.cpp Metal.' });
    } else {
      recBackend = card?.vendor === 'amd' ? 'rocm' : 'cuda';
      runtimeStatus = 'supported';
      execMode = 'native-gpu';
      runtimeSummary = 'Supported via vLLM on Linux.';
    }
  } else if (format === 'exl2') {
    recEngine = 'other';
    recBackend = 'cuda';
    runtimeStatus = card?.vendor === 'nvidia' ? 'conditional-setup' : 'unsupported-arch';
    execMode = card?.vendor === 'nvidia' ? 'external-app-workflow' : 'not-runnable-standalone';
    runtimeSummary = card?.vendor === 'nvidia' ? 'EXL2 requires ExLlamaV2 (CUDA-only, not yet managed by Lattice Aspect).' : 'EXL2 requires an NVIDIA CUDA GPU; not supported on AMD/Intel GPUs.';
  } else if (role === 'multimodal-vlm') {
    if (projectorBytes > 0) dependencies.push({ kind: 'vision-projector', name: 'mmproj vision projector', required: false, detail: `Optional vision projector (${gib(projectorBytes)}) required for image input.` });
    else caveats.push('Multimodal repository has no mmproj file detected; image input may require a separate projector or vLLM.');
  } else if (format === 'unknown') {
    runtimeStatus = 'unknown';
    recEngine = null;
    recBackend = null;
    runtimeSummary = 'Could not determine a supported local inference runtime from repository files.';
    missingInformation.push('No recognized GGUF, Safetensors, Diffusers, PyTorch, or ONNX model files were found.');
  }

  // Explicit requestedEngine override & format-engine compatibility guard
  if (opts.requestedEngine) {
    recEngine = opts.requestedEngine;
    if ((opts.requestedEngine === 'llama-cpp' || opts.requestedEngine === 'ollama') && format !== 'gguf' && format !== 'unknown') {
      runtimeStatus = 'conditional-setup';
      runtimeSummary = `${opts.requestedEngine} requires GGUF weights, but this repository ships ${format}.`;
      dependencies.push({ kind: 'runtime-app', name: 'GGUF conversion', required: true, detail: `Convert ${format} weights to GGUF or pick a GGUF repository to run with ${opts.requestedEngine}.` });
    } else if (opts.requestedEngine === 'vllm' && hardware?.platform === 'win32' && opts.requestedExecution !== 'docker-wsl' && opts.requestedExecution !== 'wsl2') {
      runtimeStatus = 'conditional-setup';
      execMode = 'wsl2-container-gpu';
      runtimeSummary = 'vLLM has no native Windows build and requires WSL2 + Docker Desktop GPU passthrough.';
      if (!dependencies.some((d) => d.kind === 'container-bridge')) {
        dependencies.push({ kind: 'container-bridge', name: 'WSL2 + Docker Desktop GPU bridge', required: true, detail: 'Required to run vLLM on Windows.' });
      }
    }
  }

  // False-positive guards: explicit backend/OS/vendor incompatibility checks (never claim "supported" on incompatible hardware/OS)
  if (recBackend === 'metal' && hardware && hardware.platform !== 'darwin') {
    runtimeStatus = 'unsupported-os';
    execMode = 'not-runnable-standalone';
    runtimeSummary = 'Apple Metal backend is only available on macOS Apple Silicon.';
  } else if ((recBackend === 'cuda' || recBackend === 'rocm' || recBackend === 'hip') && hardware?.platform === 'darwin') {
    runtimeStatus = 'unsupported-os';
    execMode = 'not-runnable-standalone';
    runtimeSummary = `${recBackend.toUpperCase()} backend is not supported on macOS; use Metal.`;
  } else if (recBackend === 'cuda' && card && card.vendor !== 'nvidia') {
    runtimeStatus = 'unsupported-arch';
    execMode = 'not-runnable-standalone';
    runtimeSummary = `CUDA requires an NVIDIA GPU; not supported on ${card.name} (${card.vendor}).`;
  } else if ((recBackend === 'rocm' || recBackend === 'hip') && card && card.vendor !== 'amd') {
    runtimeStatus = 'unsupported-arch';
    execMode = 'not-runnable-standalone';
    runtimeSummary = `${recBackend.toUpperCase()} requires an AMD GPU; not supported on ${card.name} (${card.vendor}).`;
  } else if (recBackend === 'sycl' && card && card.vendor !== 'intel') {
    runtimeStatus = 'unsupported-arch';
    execMode = 'not-runnable-standalone';
    runtimeSummary = `SYCL / oneAPI GPU backend requires an Intel GPU; not supported on ${card.name} (${card.vendor}).`;
  }

  // False-positive guard: Windows HIP/ROCm llama.cpp requires AMD HIP SDK (hipblas.dll) installed separately; Vulkan is zero-SDK
  if (hardware?.platform === 'win32' && recEngine === 'llama-cpp' && (recBackend === 'hip' || recBackend === 'rocm') && runtimeStatus === 'supported') {
    runtimeStatus = 'conditional-setup';
    runtimeSummary = 'Windows llama.cpp HIP/ROCm requires AMD HIP SDK (hipblas.dll) installed separately; Vulkan is recommended for zero-SDK AMD GPU execution.';
    dependencies.push({ kind: 'sdk', name: 'AMD HIP SDK (hipblas.dll)', required: true, detail: 'Windows HIP/ROCm builds of llama.cpp fail to load GPU devices if hipblas.dll is not installed.' });
  }

  // False-positive guard: never claim native llama.cpp / vLLM "supported" for an unrecognized or unsupported architecture
  if (runtimeStatus === 'supported' && arch.archName) {
    if (!arch.archProfile) {
      runtimeStatus = 'conditional-setup';
      runtimeSummary = `Architecture "${arch.archName}" is not yet in Lattice Aspect's verified runtime matrix; confirm your installed ${recEngine ?? 'engine'} build supports it before downloading.`;
      caveats.push(`Unrecognized architecture "${arch.archName}": runtime compatibility is unverified.`);
    } else if (recEngine === 'llama-cpp' && arch.archProfile.engines.llamaCpp === 'unsupported') {
      runtimeStatus = 'unsupported-arch';
      runtimeSummary = `Architecture "${arch.archProfile.displayName}" is not supported by llama.cpp.`;
    } else if (recEngine === 'llama-cpp' && arch.archProfile.engines.llamaCpp === 'experimental') {
      runtimeStatus = 'conditional-setup';
      runtimeSummary = `Architecture "${arch.archProfile.displayName}" has experimental llama.cpp support; verify a recent build.`;
    }
  }
  if (arch.isSsm && !caveats.some((c) => /state-space/i.test(c))) {
    caveats.push(`Pure state-space architecture (${arch.archName}): uses constant-size recurrent state rather than growing attention KV cache; requires an SSM-capable runtime.`);
  }

  // ---- Progressive Evidence Lookup (Levels 1-3; strictly scoped by engine, backend & runtime config) ----
  const targetExecution: IntelExecution = opts.requestedExecution
    ?? (execMode === 'wsl2-container-gpu' ? 'docker-wsl' : 'native');
  const evLookup = findProgressiveEvidence(inspection.repo, quant, card, requestedCtx, benchmarks, hardware?.platform, kvKeyInit, {
    engine: recEngine,
    backend: recBackend,
    execution: targetExecution,
    flashAttention: opts.flashAttention,
    ubatchSize: opts.uBatchSize,
    concurrentRequests: benchSlots,
    includeVisionProjector: opts.includeVisionProjector === true,
  });

  // ---- Hardware Fit & Context Assessments ----
  const memoryLines: string[] = [];
  if (weightBytes !== null) memoryLines.push(`Model weights (${quant ?? format}): ${gib(weightBytes)}.`);
  else missingInformation.push('Model file size could not be read from the repository listing.');
  // Separate GGUF mmproj files are optional in llama.cpp and are not loaded during text-only inference unless vision input is enabled.
  const activeProjectorBytes = format === 'gguf' && !opts.includeVisionProjector ? 0 : projectorBytes;
  if (projectorBytes > 0) {
    memoryLines.push(
      activeProjectorBytes > 0
        ? `Vision projector (mmproj): ${gib(projectorBytes)}.`
        : `Optional vision projector (mmproj): ${gib(projectorBytes)} (not loaded in text-only mode; add when --mmproj / vision input is enabled).`,
    );
  }
  // On Unified Memory Architecture (UMA) systems (Apple Silicon, AMD Strix Halo), if reported free VRAM is within 10 GiB of total physical RAM, reserve OS/kernel headroom.
  const umaOsReserveBytes = isUma && sysTotal !== null && cardFree !== null && cardFree > sysTotal - 10 * GIB
    ? Math.min(16 * GIB, Math.max(6 * GIB, Math.round(sysTotal * 0.10)))
    : 0;
  const effectiveCardFree = cardFree !== null ? Math.max(0, cardFree - umaOsReserveBytes - displayReserve) : null;
  if (umaOsReserveBytes > 0) {
    memoryLines.push(`Unified-memory OS/kernel reserve: ${gib(umaOsReserveBytes)} (shared pool with system RAM).`);
  }
  if (cardDrivesDisplay) {
    memoryLines.push(DISPLAY_CARD_CAUTION);
    caveats.push(DISPLAY_CARD_CAUTION);
  }
  if (displayReserve > 0) {
    memoryLines.push(`Windows display reserve (adapter drives an active display): ${gib(displayReserve)}. ${WINDOWS_DISPLAY_RESERVE_CAVEAT}`);
    caveats.push(WINDOWS_DISPLAY_RESERVE_CAVEAT);
  }
  const isRocmUma = isUma && (recBackend === 'rocm' || recBackend === 'hip');
  const isContainerExec = targetExecution === 'docker-linux' || targetExecution === 'docker-wsl';
  const isHybridOrSsm = arch.memoryModel === 'hybrid-interval' || arch.memoryModel === 'ssm-constant';
  const isSparseAttn = arch.memoryModel === 'hybrid-interval' || arch.memoryModel === 'sliding-window' || arch.memoryModel === 'mla-compressed';
  const isConstantCtx = arch.memoryModel === 'ssm-constant' || arch.memoryModel === 'fixed-encoder';
  const kvKey = (opts.kvCacheType ?? 'f16').toLowerCase();

  // Probe unified memory breakdown at requestedCtx for headline memory lines (M6: single shared estimator)
  const reqMemProbe = computeUnifiedMemory({
    weightsBytes: weightBytes,
    projectorBytes: activeProjectorBytes,
    contextTokens: requestedCtx,
    kvCacheType: kvKey,
    kvPerTokenFull: arch.kvPerTokenFull,
    kvPerTokenSliding: arch.kvPerTokenSliding,
    allLayersSliding: arch.allLayersSliding,
    slidingWindowTokens: arch.slidingWindow,
    isConstantContext: isConstantCtx,
    isHybridOrSsm,
    isSparseAttention: isSparseAttn,
    isMoe: arch.isMoe,
    queryHeads: arch.queryHeads,
    flashAttention: opts.flashAttention,
    uBatchSize,
    concurrentSlots,
    isUnifiedMemory: isUma,
    backend: recBackend,
    execution: targetExecution,
    windowScratch: displayReserve > 0,
  });
  if (reqMemProbe.backendUmaWorkspaceBytes > 0) {
    memoryLines.push(
      isRocmUma
        ? `Unified-memory ROCm/HIP backend workspace (conservative estimate): ${gib(reqMemProbe.backendUmaWorkspaceBytes)}.`
        : `Unified-memory Vulkan runtime headroom (conservative estimate): ${gib(reqMemProbe.backendUmaWorkspaceBytes)}.`,
    );
  }
  if (reqMemProbe.containerUmaReserveBytes > 0) {
    memoryLines.push(`Containerized unified-memory cgroup headroom (${targetExecution}, conservative estimate): ${gib(reqMemProbe.containerUmaReserveBytes)}.`);
  }
  if (reqMemProbe.ubatchComputeScratchBytes > 0) {
    memoryLines.push(`Large micro-batch (-ub ${uBatchSize} vs 512 default) compute scratch (conservative estimate): +${gib(reqMemProbe.ubatchComputeScratchBytes)}.`);
  }
  if (opts.concurrentRequests !== undefined && opts.concurrentRequests > 1) {
    memoryLines.push(`Concurrent slots (${concurrentSlots}x): full-attention KV is shared under unified cache; sliding-window layers reserve ${concurrentSlots}x window + ${uBatchSize} cells.`);
  }
  if (reqMemProbe.nonFaAttnScratchBytes > 0) {
    const ubNote = uBatchSize !== 512 ? ` at -ub ${uBatchSize}` : '';
    memoryLines.push(`Non-Flash-Attention (-fa 0) KQ score matrix overhead at ${requestedCtx.toLocaleString('en-US')} tokens${ubNote}: ~${gib(reqMemProbe.nonFaAttnScratchBytes)} (enable Flash Attention to eliminate O(N_ctx) scratch).`);
  }

  // Multi-GPU aggregate VRAM pool (apply assumedDesktopFor when free VRAM is unknown)
  const sameVendorDiscrete = !isUma && card ? discreteCards.filter((g) => g.vendor === card.vendor) : [];
  const normPrimary = card ? normalizeGpuModel(card.name) : '';
  const isHomogeneousMulti = sameVendorDiscrete.length >= 2 && sameVendorDiscrete.every((g) => normalizeGpuModel(g.name) === normPrimary);
  const canMultiGpuPool = !isUma && (isHomogeneousMulti || (opts.allowMultiGpuSplit === true && discreteCards.length >= 2));
  const poolCards = isHomogeneousMulti ? sameVendorDiscrete : (opts.allowMultiGpuSplit === true ? discreteCards : []);
  const pooledGpuFree = canMultiGpuPool
    ? poolCards.reduce((sum, g) => {
      const fc = hwFitCards.find((c) => c.id === g.id);
      const gTotal = g.dedicatedTotalBytes.value;
      const gDesk = fc ? assumedDesktopFor(fc) : 0;
      const gFree = g.dedicatedFreeBytes.value ?? (gTotal !== null ? Math.max(0, gTotal - gDesk) : 0);
      return sum + Math.max(0, gFree - (fc ? displayReserveFor(fc) : 0));
    }, 0)
    : 0;
  const discreteFitCard: FitCard | null = !isUma && card
    ? {
      id: card.id, name: card.name, vendor: card.vendor,
      totalBytes: card.dedicatedTotalBytes.value, freeBytes: card.dedicatedFreeBytes.value, integrated: false,
      ...(card.drivesDisplay ? { drivesDisplay: card.drivesDisplay.value } : {}),
      ...(hardware?.platform ? { platform: hardware.platform } : {}),
    }
    : null;
  if (weightBytes !== null) {
    memoryLines.push(`Estimate only: weights + KV cache + 1.0 GiB margin${displayReserve > 0 ? ` + ${gib(displayReserve)} Windows display reserve + llama.cpp's buffers that grow with the window (2 MiB per 1,024 tokens; both measured on an NVIDIA card under Windows with Vulkan only)` : ''}. Actual allocation varies with backend and flags (such as flash attention off or large micro-batch sizes).`);
  }

  const isAutoregressive = role === 'llm' || role === 'multimodal-vlm' || (role === 'mlx-apple-only' && hardware?.platform === 'darwin');
  const boundedInputWindows = opts.contextWindows
    ? [...new Set(opts.contextWindows.filter((n) => typeof n === 'number' && Number.isFinite(n) && n >= 256).map((n) => Math.min(4_194_304, Math.floor(n))))].slice(0, 8)
    : null;
  const rawWindows = isAutoregressive
    ? boundedInputWindows
      ? [...boundedInputWindows]
      : [32768, 131072, 262144].filter((w) => !arch.nativeContext || w <= arch.nativeContext)
    : role === 'embedding' || role === 'reranker' ? [Math.min(arch.nativeContext ?? 8192, 8192)] : [];
  if (isAutoregressive && opts.requestedContextTokens && !rawWindows.includes(requestedCtx)) {
    rawWindows.push(requestedCtx);
    rawWindows.sort((a, b) => a - b);
  }
  if (isAutoregressive && opts.requestedContextTokens && arch.nativeContext && requestedCtx > arch.nativeContext) {
    caveats.push(`Requested context (${requestedCtx.toLocaleString('en-US')} tokens) exceeds native context (${arch.nativeContext.toLocaleString('en-US')}); requires RoPE/YaRN scaling.`);
  }
  const evalWindows = rawWindows.length
    ? rawWindows
    : isAutoregressive ? [arch.nativeContext ?? 4096] : [];

  const contextAssessments: ContextWindowAssessment[] = evalWindows.map((w) => {
    const mem = computeUnifiedMemory({
      weightsBytes: weightBytes,
      projectorBytes: activeProjectorBytes,
      contextTokens: w,
      kvCacheType: kvKey,
      kvPerTokenFull: arch.kvPerTokenFull,
      kvPerTokenSliding: arch.kvPerTokenSliding,
      allLayersSliding: arch.allLayersSliding,
      slidingWindowTokens: arch.slidingWindow,
      isConstantContext: isConstantCtx,
      isHybridOrSsm,
      isSparseAttention: isSparseAttn,
      isMoe: arch.isMoe,
      queryHeads: arch.queryHeads,
      flashAttention: opts.flashAttention,
      uBatchSize,
      concurrentSlots,
      isUnifiedMemory: isUma,
      backend: recBackend,
      execution: targetExecution,
      windowScratch: displayReserve > 0,
    });
    const computeMargin = mem.computeMarginBytes;
    if (weightBytes === null || !hardware || !card || effectiveCardFree === null) {
      return { contextTokens: w, hardwareFit: 'unknown', practicallyUsable: null, estimatedVramGiB: null, evidenceLevel: 5, label: 'Insufficient information' };
    }
    if (mem.kvCacheBytes === null || mem.totalRequiredBytes === null) {
      if (weightBytes + computeMargin > effectiveCardFree) {
        if (isUma) {
          return { contextTokens: w, hardwareFit: 'exceeds-resources', practicallyUsable: false, estimatedVramGiB: Number(((weightBytes + computeMargin) / GIB).toFixed(1)), evidenceLevel: 4, label: 'Exceeds unified memory pool' };
        }
        const canOffload = sysFree !== null && weightBytes + computeMargin <= effectiveCardFree + Math.max(0, sysFree - SYSTEM_RESERVE_BYTES);
        return { contextTokens: w, hardwareFit: canOffload ? 'cpu-offload' : 'exceeds-resources', practicallyUsable: false, estimatedVramGiB: Number(((weightBytes + computeMargin) / GIB).toFixed(1)), evidenceLevel: 4, label: canOffload ? 'CPU offload required (weights alone exceed VRAM)' : 'Exceeds available VRAM + RAM' };
      }
      return { contextTokens: w, hardwareFit: 'unknown', practicallyUsable: null, estimatedVramGiB: null, evidenceLevel: 5, label: 'Weights fit; KV cache unknown (missing layer facts)' };
    }
    // M4: Same-card calibration holds and conditioned spills agree with windowLadder / windowChoices / openView / modelFit / evaluateCompatibility.
    const cal = discreteFitCard && card && format === 'gguf' && chosenSha256
      ? calibrationVerdictFor({
        query: {
          bytes: weightBytes + activeProjectorBytes,
          sha256: chosenSha256,
          vendor: card.vendor,
          deviceId: card.deviceId,
          backend: recBackend,
          kvCacheType: kvKey,
          ...(plannedFa !== undefined ? { flashAttention: plannedFa } : {}),
          ubatch: uBatchSize,
          slots: concurrentSlots,
          hasSliding: arch.allLayersSliding || (arch.kvPerTokenSliding ?? 0) > 0,
          hasRecurrent: isHybridOrSsm,
          ...(opts.loadMode !== undefined ? { loadMode: opts.loadMode } : {}),
          ...(opts.build !== undefined ? { build: opts.build } : {}),
        },
        window: w,
        currentFreeBytes: card.dedicatedFreeBytes.value,
        cardName: card.name,
      })
      : { kind: 'none' as const };
    if (cal.kind === 'hold') {
      return { contextTokens: w, hardwareFit: 'gpu-resident', practicallyUsable: true, estimatedVramGiB: cal.run.vramGiB, evidenceLevel: 2, label: cal.headline };
    }
    const total = mem.totalRequiredBytes;
    const estGiB = Number((total / GIB).toFixed(1));
    // M6: For standard discrete cards, judge single-card fit through the exact same estimateFit() used by the cockpit.
    const singleCardFit = cal.kind !== 'spill' && discreteFitCard
      ? estimateFit({
        fileBytes: weightBytes + activeProjectorBytes,
        contextTokens: w,
        contextBytes: mem.kvCacheBytes + mem.windowScratchBytes,
        marginBytesPerCard: computeMargin,
        kvCacheType: kvKey,
      }, [discreteFitCard])
      : null;
    const fitsSingleCard = cal.kind === 'spill'
      ? false
      : singleCardFit
        ? singleCardFit.verdict === 'fits'
        : total <= effectiveCardFree;
    if (fitsSingleCard && singleCardFit?.tight) {
      return { contextTokens: w, hardwareFit: 'gpu-resident', practicallyUsable: true, estimatedVramGiB: estGiB, evidenceLevel: 4, label: TIGHT_LABEL, tight: true };
    }
    if (fitsSingleCard) {
      const headroom = effectiveCardFree - total;
      const tight = headroom < (isRocmUma ? 4 * GIB : 2 * GIB);
      // M3: Stamp L1/L2 ONLY when an actual matching success record covers this window (never from a failure)
      const ctxEvLevel: EvidenceLevel = evLookup.level <= 2 && evLookup.record !== null && !evLookup.verifiedFailure && w <= requestedCtx ? evLookup.level : 4;
      return { contextTokens: w, hardwareFit: 'gpu-resident', practicallyUsable: true, estimatedVramGiB: estGiB, evidenceLevel: ctxEvLevel, label: tight ? 'Requires further verification (tight VRAM margin)' : 'Estimated compatible' };
    }
    if (cal.kind === 'spill') {
      const ramUsable = sysFree !== null ? Math.max(0, sysFree - SYSTEM_RESERVE_BYTES) : 0;
      const canOffload = !isUma && total <= effectiveCardFree + ramUsable;
      return { contextTokens: w, hardwareFit: canOffload ? 'cpu-offload' : 'exceeds-resources', practicallyUsable: false, estimatedVramGiB: cal.run.vramGiB, evidenceLevel: 2, label: cal.headline };
    }
    // Multi-GPU split check (before falling back to CPU offload)
    if (canMultiGpuPool && poolCards.length >= 2) {
      const splitOverhead = Math.round(total * 0.04) + (poolCards.length - 1) * 0.5 * GIB;
      if (total + splitOverhead <= pooledGpuFree) {
        return { contextTokens: w, hardwareFit: 'multi-gpu-split', practicallyUsable: true, estimatedVramGiB: Number(((total + splitOverhead) / GIB).toFixed(1)), evidenceLevel: 4, label: `Fits across ${poolCards.length} GPUs (${isHomogeneousMulti ? 'homogeneous' : 'heterogeneous'} layer split)` };
      }
    }
    // On Unified Memory Architecture, GPU and CPU share the exact same physical RAM pool — never double-count as CPU offload
    if (isUma) {
      return { contextTokens: w, hardwareFit: 'exceeds-resources', practicallyUsable: false, estimatedVramGiB: estGiB, evidenceLevel: 4, label: 'Exceeds unified memory headroom (high OOM risk)' };
    }
    const ramUsable = sysFree !== null ? Math.max(0, sysFree - SYSTEM_RESERVE_BYTES) : 0;
    if (total <= effectiveCardFree + ramUsable) {
      const spillRatio = (total - effectiveCardFree) / total;
      const practical = arch.isMoe ? spillRatio < 0.45 : spillRatio < 0.25;
      return { contextTokens: w, hardwareFit: 'cpu-offload', practicallyUsable: practical, estimatedVramGiB: estGiB, evidenceLevel: 4, label: practical ? 'CPU offload required (moderate slowdown)' : 'CPU offload required (likely too slow for practical use)' };
    }
    return { contextTokens: w, hardwareFit: 'exceeds-resources', practicallyUsable: false, estimatedVramGiB: estGiB, evidenceLevel: 4, label: 'Exceeds available GPU VRAM and system RAM' };
  });

  // Determine overall Hardware Fit
  let fitStatus: HardwareFitStatus = 'unknown';
  let practicallyUsable: boolean | null = null;
  let vramMin: number | null = null;
  let vramMax: number | null = null;
  let fitSummary = 'Insufficient metadata or unread hardware profile.';

  if (!hardware) {
    missingInformation.push('This PC hardware profile has not been read yet.');
  } else if (weightBytes === null) {
    fitStatus = 'unknown';
    fitSummary = 'Cannot estimate memory fit without model file sizes.';
  } else if (role === 'image-gen' || role === 'video-gen') {
    const activationOverhead = role === 'video-gen' ? 4 * GIB : 2.5 * GIB;
    const low = weightBytes + activationOverhead;
    const high = weightBytes + activationOverhead * 2;
    vramMin = Number((low / GIB).toFixed(1));
    vramMax = Number((high / GIB).toFixed(1));
    memoryLines.push(`Estimated ${role === 'video-gen' ? 'video' : 'image'} working VRAM (weights + activations): ${vramMin}–${vramMax} GiB.`);
    if (cardFree !== null && low <= cardFree) {
      fitStatus = 'gpu-resident';
      practicallyUsable = true;
      fitSummary = `Estimated to fit ${card!.name} (${vramMin}–${vramMax} GiB).`;
    } else if (sysFree !== null && low <= (cardFree ?? 0) + Math.max(0, sysFree - SYSTEM_RESERVE_BYTES)) {
      fitStatus = 'cpu-offload';
      practicallyUsable = true;
      fitSummary = `Exceeds single-GPU VRAM; requires dynamic VRAM / RAM offload (recommend ComfyUI --enable-dynamic-vram${role === 'video-gen' ? ' --fast-disk' : ''}).`;
    } else {
      fitStatus = 'exceeds-resources';
      practicallyUsable = false;
      fitSummary = `Estimated working memory (${vramMin} GiB+) exceeds available GPU VRAM and system RAM.`;
    }
  } else if (role === 'asr-speech' || role === 'tts-audio' || role === 'vision-encoder' || ((role === 'embedding' || role === 'reranker') && arch.kvPerTokenFull === null)) {
    const total = weightBytes + 0.5 * GIB;
    vramMin = Number((total / GIB).toFixed(2));
    vramMax = Number(((total + 0.5 * GIB) / GIB).toFixed(2));
    if (cardFree !== null && total <= cardFree) {
      fitStatus = 'gpu-resident';
      practicallyUsable = true;
      fitSummary = `Fits easily in GPU memory (~${vramMin} GiB).`;
    } else if (sysFree !== null && total <= Math.max(0, sysFree - SYSTEM_RESERVE_BYTES)) {
      fitStatus = 'ram-only';
      practicallyUsable = weightBytes <= 4 * GIB;
      execMode = 'native-cpu';
      fitSummary = `Fits in system RAM (~${vramMin} GiB) for CPU inference.`;
    } else {
      fitStatus = 'exceeds-resources';
      practicallyUsable = false;
      fitSummary = 'Exceeds available memory.';
    }
  } else {
    // LLM / VLM / Embedding / Reranker
    const targetCtxAssess = contextAssessments.find((c) => c.contextTokens === requestedCtx) ?? contextAssessments[contextAssessments.length - 1];
    if (arch.kvPerTokenFull === null && (role === 'llm' || role === 'multimodal-vlm')) {
      missingInformation.push('Architecture layer facts (layers, KV heads, head dim) were not available to compute KV cache memory.');
    }
    if (targetCtxAssess) {
      fitStatus = targetCtxAssess.hardwareFit;
      practicallyUsable = targetCtxAssess.practicallyUsable;
      const validEsts = contextAssessments.map((c) => c.estimatedVramGiB).filter((n): n is number => n !== null);
      if (validEsts.length) { vramMin = Math.min(...validEsts); vramMax = Math.max(...validEsts); }
      else { vramMin = Number((weightBytes / GIB).toFixed(1)); vramMax = vramMin; }
      fitSummary = targetCtxAssess.label;
      if (fitStatus === 'cpu-offload' && execMode === 'native-gpu') execMode = 'native-gpu-offload';
      if (fitStatus === 'multi-gpu-split' && !isHomogeneousMulti) {
        caveats.push(`Heterogeneous multi-GPU split across ${poolCards.length} GPUs (${poolCards.map((g) => g.name).join(' + ')}): requires explicit split ratios and runs at the slower card's bandwidth.`);
      }
      if (isRocmUma && targetCtxAssess.estimatedVramGiB !== null && effectiveCardFree !== null) {
        const headroomGiB = (effectiveCardFree / GIB) - targetCtxAssess.estimatedVramGiB;
        if (headroomGiB < 6) {
          caveats.push(`Unified-memory ROCm/HIP headroom is tight (${headroomGiB.toFixed(1)} GiB remaining${isContainerExec ? ' inside container cgroup' : ''}${uBatchSize > 512 ? ` at -ub ${uBatchSize}` : ''}): if OOM occurs, try -ub 512, q8_0 KV cache, or Vulkan RADV.`);
        }
      }
    }
  }

  if (role === 'unknown' && !missingInformation.length) {
    missingInformation.push('Repository metadata (pipeline tag, library, and config files) did not identify a supported model modality or runnable format.');
  }

  // ---- Verified-Measurement Precedence (exact matching engine/backend/runtime config overrides estimates) ----
  const hasBlockingDependency = dependencies.some((d) => d.required);
  let evidenceDiscrepancy: ModelPageAssessment['evidenceDiscrepancy'];
  const exactVerifiedSuccess =
    evLookup.record &&
    (evLookup.level === 1 || evLookup.level === 2) &&
    evLookup.record.outcome.status === 'success' &&
    (evLookup.record.runtime.gpuLayers === undefined || evLookup.record.runtime.gpuLayers >= 50) &&
    runtimeStatus !== 'unsupported-os' &&
    runtimeStatus !== 'unsupported-arch' &&
    !hasBlockingDependency;

  if (exactVerifiedSuccess && evLookup.record) {
    const rec = evLookup.record;
    if (evLookup.verifiedFailure) {
      caveats.push(`Conflicting runtime record preserved: ${evLookup.verifiedFailure.runtime.version} reported ${evLookup.verifiedFailure.outcome.status} (${evLookup.verifiedFailure.outcome.failureKind}); matching success used ${rec.runtime.version}.`);
    }
    const measVram = typeof rec.metrics.peakVramGiB === 'number' && rec.metrics.peakVramGiB > 0 ? rec.metrics.peakVramGiB : null;
    if (fitStatus !== 'gpu-resident') {
      const priorFit = fitStatus;
      const estNote = vramMax !== null ? `${vramMax} GiB` : priorFit;
      const summary = `Verified GPU-resident on ${card?.name ?? rec.hardware.gpu.name} (${rec.runtime.engine} / ${rec.runtime.backend})${measVram !== null ? ` (${measVram} GiB measured)` : ''}; analytical memory model was conservative (${estNote}).`;
      caveats.push(summary);
      evidenceDiscrepancy = {
        verifiedOutcome: 'success',
        analyticalFit: priorFit,
        analyticalEstimateGiB: vramMax,
        measuredVramGiB: measVram,
        recordId: rec.id,
        summary,
      };
      fitStatus = 'gpu-resident';
      practicallyUsable = true;
      execMode = 'native-gpu';
      fitSummary = measVram !== null
        ? `Verified GPU-resident (${measVram} GiB measured; ${rec.provenance.sourceName}).`
        : `Verified GPU-resident (${rec.provenance.sourceName}).`;
      for (const ca of contextAssessments) {
        if (ca.contextTokens <= (rec.context.servedTokens ?? rec.context.configuredTokens)) {
          ca.hardwareFit = 'gpu-resident';
          ca.practicallyUsable = true;
          ca.evidenceLevel = evLookup.level;
          ca.label = evLookup.level === 1 ? 'Verified working locally' : 'Matching published benchmark';
        }
      }
    }
  } else if (evLookup.verifiedFailure) {
    const fail = evLookup.verifiedFailure;
    if ((fail.outcome.status === 'spilled' || fail.outcome.status === 'oom') && fitStatus === 'gpu-resident') {
      const priorFit = fitStatus;
      const summary = `Verified ${fail.outcome.status} on ${fail.hardware.gpu.name} (${fail.runtime.engine} / ${fail.runtime.backend}) overrides analytical estimate (${vramMax ?? '?'} GiB).`;
      evidenceDiscrepancy = {
        verifiedOutcome: fail.outcome.status,
        analyticalFit: priorFit,
        analyticalEstimateGiB: vramMax,
        measuredVramGiB: typeof fail.metrics.peakVramGiB === 'number' ? fail.metrics.peakVramGiB : null,
        recordId: fail.id,
        summary,
      };
      fitStatus = fail.outcome.status === 'oom' ? 'exceeds-resources' : 'cpu-offload';
      practicallyUsable = false;
      execMode = fail.outcome.status === 'oom' ? 'not-runnable-standalone' : 'native-gpu-offload';
      fitSummary = `Verified ${fail.outcome.status} on ${fail.hardware.gpu.name} (${fail.runtime.engine} / ${fail.runtime.backend}): ${fail.outcome.summary}`;
      caveats.push(summary);
    } else if (fail.outcome.status === 'runtime-failure' || fail.outcome.status === 'incompatible') {
      if (fail.outcome.failureKind === 'missing-prerequisite') {
        runtimeStatus = 'conditional-setup';
      } else {
        runtimeStatus = 'unsupported-arch';
        execMode = 'not-runnable-standalone';
      }
      runtimeSummary = `Verified ${fail.outcome.status} on ${fail.hardware.gpu.name} (${fail.runtime.engine} / ${fail.runtime.backend}): ${fail.outcome.summary}`;
      caveats.push(`Verified runtime failure on ${fail.runtime.engine} / ${fail.runtime.backend}: ${fail.outcome.summary}`);
    }
  }

  // ---- Final Evidence Level (1..5) & Performance ----
  let evidenceLevel: EvidenceLevel = evLookup.level;
  if (fitStatus === 'unknown' || runtimeStatus === 'unknown') evidenceLevel = 5;
  const levelIds: Record<EvidenceLevel, EvidenceLevelId> = {
    1: 'level-1-verified-local',
    2: 'level-2-matching-published',
    3: 'level-3-comparable-hardware',
    4: 'level-4-analytical',
    5: 'level-5-insufficient',
  };

  let perf: ModelPageAssessment['performance'] = { status: 'unknown', decodeTokPerSec: null, prefillTokPerSec: null, ttftSeconds: null, summary: 'No matching benchmark available.', matchedRecordId: null, measuredPeakVramGiB: null };
  if (evLookup.record && (evLookup.level === 1 || evLookup.level === 2 || evLookup.level === 3)) {
    const hm = headlineMetrics(evLookup.record);
    const measVram = typeof evLookup.record.metrics.peakVramGiB === 'number' && evLookup.record.metrics.peakVramGiB > 0 ? evLookup.record.metrics.peakVramGiB : null;
    perf = {
      status: evLookup.level === 1 ? 'verified' : evLookup.level === 2 ? 'published' : 'comparable-hardware',
      decodeTokPerSec: hm.decodeTokPerSec,
      prefillTokPerSec: hm.prefillTokPerSec,
      ttftSeconds: hm.ttftSeconds,
      summary: evLookup.level === 3 ? `Comparable reference (${evLookup.record.hardware.gpu.name}, ${evLookup.record.runtime.engine}/${evLookup.record.runtime.backend}): ${hm.decodeTokPerSec ?? '?'} tok/s decode — NOT measured on your exact setup.` : `${hm.decodeTokPerSec ?? '?'} tok/s decode (${evLookup.record.provenance.sourceName}).`,
      matchedRecordId: evLookup.record.id,
      measuredPeakVramGiB: measVram,
      sourceName: evLookup.record.provenance.sourceName,
      ...(evLookup.record.provenance.sourceUrl ? { sourceUrl: evLookup.record.provenance.sourceUrl } : {}),
    };
  }

  // ---- Derive 7-state summary badge & deployment state ----
  let summaryStatus: CompatibilityStatus;
  if (
    runtimeStatus === 'unsupported-arch'
    || runtimeStatus === 'unsupported-os'
    || fitStatus === 'exceeds-resources'
    || (evLookup.verifiedFailure && (evLookup.verifiedFailure.outcome.status === 'runtime-failure' || evLookup.verifiedFailure.outcome.status === 'incompatible'))
  ) summaryStatus = 'incompatible';
  else if (fitStatus === 'cpu-offload') summaryStatus = 'cpu-offload-required';
  else if (evidenceLevel === 1 && evLookup.record !== null && !hasBlockingDependency) summaryStatus = 'verified-working';
  else if (evidenceLevel === 2 && evLookup.record !== null && !hasBlockingDependency) summaryStatus = 'benchmark-available';
  else if (fitStatus === 'gpu-resident' || fitStatus === 'multi-gpu-split' || fitStatus === 'ram-only') summaryStatus = 'estimated-compatible';
  else summaryStatus = 'unknown';

  const deployment: DeploymentState = inspection.gated ? 'requires-hf-access'
    : summaryStatus === 'incompatible' ? 'not-supported-on-this-pc'
      : runtimeStatus === 'conditional-setup' ? 'requires-setup-first'
        : 'available-after-confirmation';

  const archKnowledgeTier = classifyArchKnowledgeTier({
    archProfile: arch.archProfile,
    nonStandalone: false,
    hasVerifiedExecution: (evidenceLevel === 1 || evidenceLevel === 2) && !!evLookup.record,
  });

  return {
    repo: inspection.repo, sha, cacheKey, role, format, ...archMeta, archKnowledgeTier, isMoe: arch.isMoe,
    totalParameters: arch.totalParams, activeParameters: arch.activeParams, gated: inspection.gated ?? false, licence: inspection.licence ?? null,
    targetGpu, recommendedQuantization: quant, availableQuantizations: allQuants,
    evidenceLevel, evidenceLevelId: levelIds[evidenceLevel],
    evidenceSummary: evidenceLevel === 5 ? `Insufficient information: ${missingInformation.join(' ')}` : evLookup.note,
    runtimeSupport: { status: runtimeStatus, recommendedEngine: recEngine, recommendedBackend: recBackend, summary: runtimeSummary, dependencies },
    hardwareFit: { status: fitStatus, practicallyUsable, estimatedVramGiBMin: vramMin, estimatedVramGiBMax: vramMax, weightsGiB: weightBytes !== null ? Number((weightBytes / GIB).toFixed(2)) : null, summary: fitSummary, memoryLines },
    executionMode: execMode,
    performance: perf,
    ...(evidenceDiscrepancy ? { evidenceDiscrepancy } : {}),
    summaryStatus,
    contextAssessments,
    deployment,
    metadataConflicts: arch.conflicts,
    missingInformation,
    caveats,
  };
}

// ---------------------------------------------------------------------------------------------------- coverage metrics

export interface CoverageReport {
  totalRepositories: number;
  classifiedCount: number;
  classifiedRate: number;
  actionableAssessmentCount: number;
  actionableRate: number;
  byRole: Record<string, number>;
  byEvidenceLevel: Record<number, number>;
  byHardwareFit: Record<string, number>;
  conflictCount: number;
  incompleteReasons: Array<{ repo: string; reasons: string[] }>;
}

/** Measure broad-catalog coverage, analysis success rates, data completeness, and exact incomplete reasons. */
export function summarizeCoverage(assessments: readonly ModelPageAssessment[]): CoverageReport {
  const byRole: Record<string, number> = {};
  const byEvidenceLevel: Record<number, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  const byHardwareFit: Record<string, number> = {};
  const incompleteReasons: Array<{ repo: string; reasons: string[] }> = [];
  let classifiedCount = 0;
  let actionableAssessmentCount = 0;
  let conflictCount = 0;

  for (const a of assessments) {
    byRole[a.role] = (byRole[a.role] ?? 0) + 1;
    byEvidenceLevel[a.evidenceLevel] = (byEvidenceLevel[a.evidenceLevel] ?? 0) + 1;
    byHardwareFit[a.hardwareFit.status] = (byHardwareFit[a.hardwareFit.status] ?? 0) + 1;
    if (a.role !== 'unknown') classifiedCount += 1;
    if (a.evidenceLevel <= 4) actionableAssessmentCount += 1;
    if (a.metadataConflicts.length) conflictCount += 1;
    if (a.evidenceLevel === 5 || a.missingInformation.length) {
      incompleteReasons.push({ repo: a.repo, reasons: a.missingInformation.length ? a.missingInformation : [a.evidenceSummary] });
    }
  }
  const n = assessments.length || 1;
  return {
    totalRepositories: assessments.length,
    classifiedCount,
    classifiedRate: Number((classifiedCount / n).toFixed(3)),
    actionableAssessmentCount,
    actionableRate: Number((actionableAssessmentCount / n).toFixed(3)),
    byRole,
    byEvidenceLevel,
    byHardwareFit,
    conflictCount,
    incompleteReasons,
  };
}

export { QUANT_BITS };
