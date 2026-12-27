/**
 * Reusable Architecture Knowledge Base for Lattice Aspect Model Intelligence (2026-11-23).
 *
 * Centralizes architecture-level understanding (attention/KV memory models, MoE routing, MLA compression,
 * pure SSM and hybrid SSM+attention layers, sliding-window ratios, multimodal/diffusion/speech/encoder families,
 * and engine compatibility) so newly discovered repositories inherit reusable knowledge instead of per-model hacks.
 *
 * Strictly separates:
 *  - recognized vs unrecognized architecture
 *  - analytical memory/runtime support vs benchmark-validated execution
 */

export type ArchCategory =
  | 'dense-transformer'
  | 'moe-transformer'
  | 'mla-moe'
  | 'ssm-pure'
  | 'hybrid-ssm'
  | 'vlm-multimodal'
  | 'encoder-only'
  | 'diffusion-image'
  | 'diffusion-video'
  | 'asr-speech'
  | 'tts-audio'
  | 'audio-gen'
  | 'vision-encoder';

export type ArchMemoryModel =
  | 'standard-gqa'
  | 'mla-compressed'
  | 'sliding-window'
  | 'hybrid-interval'
  | 'ssm-constant'
  | 'fixed-encoder'
  | 'diffusion-activation'
  | 'audio-fixed';

export type EngineArchSupport = 'supported' | 'experimental' | 'unsupported' | 'not-applicable';

export interface ArchProfile {
  /** Canonical architecture family identifier (lowercase slug). */
  family: string;
  /** Human-readable architecture family name. */
  displayName: string;
  /** Known HF config.json model_type, GGUF general.architecture, or Diffusers _class_name aliases (lowercase). */
  aliases: readonly string[];
  category: ArchCategory;
  memoryModel: ArchMemoryModel;
  /** Static analytical readiness (never claims local benchmark validation; that comes from the benchmark ledger). */
  analyticalSupport: 'full' | 'partial' | 'unsupported';
  /** Engine compatibility matrix for this architecture family. */
  engines: {
    llamaCpp: EngineArchSupport;
    vllm: EngineArchSupport;
    comfyui: EngineArchSupport;
    dedicated: EngineArchSupport;
  };
  /** Default fraction of layers using full attention when config.json omits layer_types / full_attention_interval. */
  defaultFullAttentionRatio?: number;
  /** Default local sliding-window token span for interleaved sliding-window families when GGUF headers omit sliding_window. */
  defaultSlidingWindow?: number;
  /** Concise reusable engineering notes surfaced as caveats when relevant. */
  notes?: string;
}

export const ARCH_KB: readonly ArchProfile[] = Object.freeze([
  // ---- Dense Transformer LLMs ----
  {
    family: 'llama',
    displayName: 'Llama (Dense Transformer / GQA)',
    aliases: ['llama', 'llama2', 'llama3', 'llama_forcausallm', 'codellama', 'smollm3', 'solar', 'solar_open2', 'internlm', 'internlm2', 'internlm3', 'minicpm', 'baichuan', 'yi', 'mistral3_text', 'nemotron', 'spatiallm_llama', 'nanbeige', 'step3p5', 'mobilint-llama', 'jais'],
    category: 'dense-transformer',
    memoryModel: 'standard-gqa',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'supported', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
  },
  {
    family: 'nemotron-nas-deci',
    displayName: 'NVIDIA Nemotron-NAS / DeciLM (Variable Per-Layer GQA Transformer)',
    aliases: ['deci', 'decilm', 'nemotron-nas', 'nemotron_nas'],
    category: 'dense-transformer',
    memoryModel: 'standard-gqa',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'supported', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
    notes: 'Neural-architecture-searched variable-GQA layers (e.g. Llama-3.3-Nemotron-Super-49B, Ultra-253B); GGUF headers report exact per-layer KV head average.',
  },
  {
    family: 'qwen2',
    displayName: 'Qwen / Qwen2 / Qwen2.5 (Dense GQA)',
    aliases: ['qwen', 'qwen2', 'qwen2_5', 'qwen2.5'],
    category: 'dense-transformer',
    memoryModel: 'standard-gqa',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'supported', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
  },
  {
    family: 'qwen3',
    displayName: 'Qwen3 (Dense GQA)',
    aliases: ['qwen3'],
    category: 'dense-transformer',
    memoryModel: 'standard-gqa',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'supported', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
  },
  {
    family: 'mistral',
    displayName: 'Mistral / Ministral (Dense + Sliding Window)',
    aliases: ['mistral', 'mistral3', 'ministral', 'ministral3', 'devstral', 'codestral'],
    category: 'dense-transformer',
    memoryModel: 'sliding-window',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'supported', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
  },
  {
    family: 'gemma2',
    displayName: 'Gemma 2 (Interleaved Sliding Window)',
    aliases: ['gemma', 'gemma2', 'gemma_embedding2', 'embedding_gemma2'],
    category: 'dense-transformer',
    memoryModel: 'sliding-window',
    analyticalSupport: 'full',
    defaultFullAttentionRatio: 0.5,
    defaultSlidingWindow: 4096,
    engines: { llamaCpp: 'supported', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
    notes: 'Alternates local sliding-window and global attention layers (1:1).',
  },
  {
    family: 'gemma3',
    displayName: 'Gemma 3 / 3n (5:1 Local/Global Attention)',
    aliases: ['gemma3', 'gemma3_text', 'gemma3n', 'gemma3n_text'],
    category: 'dense-transformer',
    memoryModel: 'sliding-window',
    analyticalSupport: 'full',
    defaultFullAttentionRatio: 1 / 6,
    defaultSlidingWindow: 1024,
    engines: { llamaCpp: 'supported', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
    notes: 'Uses 5:1 local sliding-window to global full-attention layers, keeping long-context KV cache much smaller than uniform GQA.',
  },
  {
    family: 'gemma4',
    displayName: 'Gemma 4 (Interleaved Sliding Window / Hybrid)',
    aliases: ['gemma4', 'gemma4_text', 'gemma4_unified', 'diffusion_gemma'],
    category: 'vlm-multimodal',
    memoryModel: 'sliding-window',
    analyticalSupport: 'full',
    defaultFullAttentionRatio: 1 / 6,
    defaultSlidingWindow: 1024,
    engines: { llamaCpp: 'supported', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
    notes: 'Interleaved local/global attention reduces KV cache growth; verify recent llama.cpp build for Gemma 4 graph support.',
  },
  {
    family: 'phi',
    displayName: 'Phi-2 / Phi-3 / Phi-4 (Dense Transformer)',
    aliases: ['phi', 'phi2', 'phi3', 'phi4', 'phimoe'],
    category: 'dense-transformer',
    memoryModel: 'sliding-window',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'supported', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
  },
  {
    family: 'cohere',
    displayName: 'Command R / Cohere2 (Dense)',
    aliases: ['cohere', 'cohere2', 'command-r'],
    category: 'dense-transformer',
    memoryModel: 'sliding-window',
    analyticalSupport: 'full',
    defaultFullAttentionRatio: 0.25,
    defaultSlidingWindow: 4096,
    engines: { llamaCpp: 'supported', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
  },
  {
    family: 'cohere-moe',
    displayName: 'Cohere Command-A Plus (Sliding-Window MoE)',
    aliases: ['cohere2_moe', 'cohere2moe', 'cohere2-moe'],
    category: 'moe-transformer',
    memoryModel: 'sliding-window',
    analyticalSupport: 'full',
    defaultFullAttentionRatio: 0.25,
    defaultSlidingWindow: 4096,
    engines: { llamaCpp: 'supported', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
    notes: 'Interleaves 3:1 sliding-window (4096) and global full-attention layers across sparse MoE experts.',
  },
  {
    family: 'granite',
    displayName: 'IBM Granite (Dense)',
    aliases: ['granite'],
    category: 'dense-transformer',
    memoryModel: 'standard-gqa',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'supported', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
  },
  {
    family: 'starcoder',
    displayName: 'StarCoder / StarCoder2',
    aliases: ['starcoder', 'starcoder2', 'gpt_bigcode'],
    category: 'dense-transformer',
    memoryModel: 'sliding-window',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'supported', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
  },
  {
    family: 'glm4',
    displayName: 'GLM-4 / ChatGLM',
    aliases: ['glm', 'glm4', 'chatglm'],
    category: 'dense-transformer',
    memoryModel: 'standard-gqa',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'supported', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
  },
  {
    family: 'olmo',
    displayName: 'OLMo / OLMo 2 / OLMo 3',
    aliases: ['olmo', 'hf_olmo', 'olmo2', 'olmo3'],
    category: 'dense-transformer',
    memoryModel: 'standard-gqa',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'supported', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
  },
  {
    family: 'exaone',
    displayName: 'EXAONE 3 / 3.5 / 4 / 4.5 / K-EXAONE',
    aliases: ['exaone', 'exaone4', 'exaone4_5', 'exaone_moe', 'mobilint_exaone', 'mobilint_exaone4'],
    category: 'dense-transformer',
    memoryModel: 'standard-gqa',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'supported', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
  },
  {
    family: 'gpt2-legacy',
    displayName: 'GPT-2 / GPT-NeoX / OPT / BLOOM / CodeGen / Falcon (Legacy Dense)',
    aliases: ['gpt2', 'gpt_neox', 'gpt_neo', 'gptj', 'codegen', 'opt', 'bloom', 'falcon', 'mpt', 'stablelm', 'persimmon', 'orion', 'openelm', 'biogpt', 't5', 'mt5', 'bart', 'mbart', 'm2m_100'],
    category: 'dense-transformer',
    memoryModel: 'standard-gqa',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'supported', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
  },
  {
    family: 'bitnet',
    displayName: 'BitNet b1.58 (1.58-bit Ternary Transformer)',
    aliases: ['bitnet', 'bitnet_b158', 'bitnet_b1.58', 'bitnet_25'],
    category: 'dense-transformer',
    memoryModel: 'standard-gqa',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'supported', vllm: 'experimental', comfyui: 'not-applicable', dedicated: 'supported' },
    notes: '1.58-bit ternary weights; runs best via llama.cpp BitNet kernels or bitnet.cpp.',
  },
  {
    family: 'seed-oss',
    displayName: 'Seed-OSS / Hunyuan / Spark / MiMo / K2-Horizon / Apertus / Muse (Dense & MoE)',
    aliases: ['seed_oss', 'hunyuan_v1_dense', 'hunyuan-dense', 'hy_v3', 'hy_v4', 'hy_v4_flash', 'hy_v4_dfly', 'spark2_5', 'dspark', 'k2_horizon', 'muse_glimmer', 'muse_spark', 'mimo_v2', 'mimo_v2_flash', 'mimo2', 'apertus', 'apertus1p5_text', 'arcee', 'afmoe', 'ernie4_5'],
    category: 'dense-transformer',
    memoryModel: 'sliding-window',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'experimental', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
    notes: 'Newer architecture family; verify llama.cpp or vLLM version support before downloading.',
  },
  {
    family: 'flint-kolibri-moe',
    displayName: 'Flint / Kolibri (Interleaved Sliding-Window Sparse MoE)',
    aliases: ['flint', 'kolibri1', 'kolibri1_1'],
    category: 'moe-transformer',
    memoryModel: 'sliding-window',
    analyticalSupport: 'full',
    defaultFullAttentionRatio: 0.25,
    engines: { llamaCpp: 'experimental', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
    notes: 'Interleaves short sliding-window layers with periodic full/indexed attention layers; verify recent llama.cpp or vLLM build.',
  },

  // ---- Mixture-of-Experts (MoE) Transformers ----
  {
    family: 'mixtral',
    displayName: 'Mixtral / Mistral-Large-4 (Sparse MoE)',
    aliases: ['mixtral', 'turbosparsemixtral', 'mistral_large4_text', 'mistral_large4', 'sparsetral'],
    category: 'moe-transformer',
    memoryModel: 'sliding-window',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'supported', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
  },
  {
    family: 'qwen3-moe',
    displayName: 'Qwen2-MoE / Qwen3-MoE',
    aliases: ['qwen2_moe', 'qwen2moe', 'qwen3_moe', 'qwen3moe', 'qwen3_coder'],
    category: 'moe-transformer',
    memoryModel: 'standard-gqa',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'supported', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
  },
  {
    family: 'llama4',
    displayName: 'Llama 4 (MoE / Multimodal)',
    aliases: ['llama4', 'llama4_text'],
    category: 'moe-transformer',
    memoryModel: 'hybrid-interval',
    analyticalSupport: 'full',
    defaultFullAttentionRatio: 0.25,
    engines: { llamaCpp: 'supported', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
    notes: 'Interleaves chunked local attention with global NoPE layers.',
  },
  {
    family: 'gpt-oss',
    displayName: 'GPT-OSS (MoE + Sliding Window)',
    aliases: ['gpt_oss', 'gptoss'],
    category: 'moe-transformer',
    memoryModel: 'sliding-window',
    analyticalSupport: 'full',
    defaultFullAttentionRatio: 0.5,
    defaultSlidingWindow: 128,
    engines: { llamaCpp: 'supported', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
    notes: 'Native MXFP4 experts + alternating sliding-window attention; requires recent llama.cpp or vLLM build.',
  },
  {
    family: 'granite-moe',
    displayName: 'IBM Granite MoE',
    aliases: ['granitemoe', 'granitemoeshared'],
    category: 'moe-transformer',
    memoryModel: 'standard-gqa',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'supported', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
  },
  {
    family: 'laguna-moe',
    displayName: 'Poolside Laguna (3:1 Sliding-Window Sparse MoE)',
    aliases: ['laguna', 'laguna_moe'],
    category: 'moe-transformer',
    memoryModel: 'sliding-window',
    analyticalSupport: 'full',
    defaultFullAttentionRatio: 0.25,
    defaultSlidingWindow: 512,
    engines: { llamaCpp: 'supported', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
    notes: 'Interleaves 3:1 sliding-window (512) and global full-attention layers across 256 sparse MoE experts up to 1M context.',
  },
  {
    family: 'beam-moe',
    displayName: 'Reflection Beam (5:1 Sliding-Window Sparse MoE)',
    aliases: ['beam'],
    category: 'moe-transformer',
    memoryModel: 'sliding-window',
    analyticalSupport: 'full',
    defaultFullAttentionRatio: 1 / 6,
    defaultSlidingWindow: 512,
    engines: { llamaCpp: 'experimental', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
    notes: 'Interleaves 5:1 sliding-window (512) and full-attention layers across 256 sparse MoE experts up to 1M context.',
  },
  {
    family: 'dbrx-arctic-olmoe',
    displayName: 'OLMoE / Arctic / DBRX / Bailing / MiniMax-M2/M3 / Mellum / Solar-Open / Sarvam-MoE / LongCat / Grok MoE',
    aliases: ['olmoe', 'dbrx', 'arctic', 'grok', 'deepseek', 'hunyuan_v1_moe', 'hunyuan-moe', 'ernie4_5_moe', 'glm4_moe', 'minimax', 'minimax_m1', 'minimax_m2', 'minimaxm3sparse', 'minimax_m3', 'minimaxm31_sakura', 'mellum', 'dots1', 'bailing_moe', 'bailingmoe', 'bailingmoe2', 'bailingmoe3', 'bailing_moe_v3', 'bailingmoev3vl', 'bailing_hybrid', 'solar_open', 'sarvam_moe', 'longcat_flash', 'longcatflash'],
    category: 'moe-transformer',
    memoryModel: 'standard-gqa',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'supported', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
  },

  // ---- Multi-head Latent Attention (MLA) MoE ----
  {
    family: 'deepseek-mla',
    displayName: 'DeepSeek-V2 / V3 / V3.2 / V4 / R1 / Kimi-K2 / Sarvam-MLA / MiniCPM3 / Xing4 (MLA)',
    aliases: ['deepseek_v2', 'deepseek_v3', 'deepseek_v32', 'deepseek32', 'deepseek_v4', 'deepseek_v41', 'deepseek4', 'deepseek41', 'deepseek4_vision', 'deepseek_vl_v2', 'deepseek2', 'deepseek2-ocr', 'kimi_k2', 'glm4_moe_lite', 'xing4_0', 'minicpm3', 'sarvam_mla'],
    category: 'mla-moe',
    memoryModel: 'mla-compressed',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'supported', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
    notes: 'Multi-head Latent Attention (MLA) compresses KV cache to (kv_lora_rank + qk_rope_head_dim) per layer — roughly 10-25x smaller than standard GQA.',
  },
  {
    family: 'mistral4-mla',
    displayName: 'Mistral Small 4 (MLA Sparse MoE Multimodal)',
    aliases: ['mistral4', 'mistral4_text'],
    category: 'mla-moe',
    memoryModel: 'mla-compressed',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'supported', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
    notes: 'Uses Multi-head Latent Attention (MLA, kv_lora_rank=256 + qk_rope_head_dim=64) across 128 sparse experts for ultra-compact KV cache up to 1M context.',
  },
  {
    family: 'kimi-linear',
    displayName: 'Kimi-Linear / Kimi-K3 (Hybrid Linear Attention + MLA MoE)',
    aliases: ['kimi_linear', 'kimi_k3', 'kimi_k31', 'kimi_k31_moe'],
    category: 'hybrid-ssm',
    memoryModel: 'mla-compressed',
    analyticalSupport: 'full',
    defaultFullAttentionRatio: 0.25,
    engines: { llamaCpp: 'supported', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
    notes: 'Hybrid linear attention + periodic MLA attention layers.',
  },
  {
    family: 'glm5-hybrid-mla',
    displayName: 'GLM-5 / GLM-5.2 / GLM-5.3 (Hybrid Linear + Sparse MLA MoE)',
    aliases: ['glm5_next', 'glm5-next', 'glm5_next_text', 'glm_moe_dsa', 'glm_dsa', 'glm5'],
    category: 'mla-moe',
    memoryModel: 'mla-compressed',
    analyticalSupport: 'full',
    defaultFullAttentionRatio: 0.25,
    engines: { llamaCpp: 'experimental', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
    notes: 'Hybrid linear attention + periodic sparse MLA layers; verify recent engine build support.',
  },

  // ---- Pure State-Space Models (SSM) ----
  {
    family: 'mamba',
    displayName: 'Mamba / Mamba-2 / Falcon-Mamba (Pure SSM)',
    aliases: ['mamba', 'mamba2', 'falcon_mamba'],
    category: 'ssm-pure',
    memoryModel: 'ssm-constant',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'supported', vllm: 'experimental', comfyui: 'not-applicable', dedicated: 'not-applicable' },
    notes: 'Pure state-space architecture: constant-size recurrent state independent of context length; requires an SSM-capable runtime.',
  },
  {
    family: 'rwkv',
    displayName: 'RWKV v5 / v6 / v7 (Pure Linear RNN / SSM)',
    aliases: ['rwkv', 'rwkv5', 'rwkv6', 'rwkv7', 'rwkv6qwen2'],
    category: 'ssm-pure',
    memoryModel: 'ssm-constant',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'supported', vllm: 'unsupported', comfyui: 'not-applicable', dedicated: 'supported' },
    notes: 'Linear RNN/SSM with constant memory state across context length; runs via llama.cpp or RWKV Runner.',
  },
  {
    family: 'xlstm',
    displayName: 'xLSTM (Matrix-Memory Recurrent SSM)',
    aliases: ['xlstm', 'xlstm_7b'],
    category: 'ssm-pure',
    memoryModel: 'ssm-constant',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'experimental', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'supported' },
    notes: 'Extended LSTM recurrent architecture with constant-size matrix memory independent of context length.',
  },

  // ---- Hybrid SSM / Linear-Attention + Attention Models ----
  {
    family: 'qwen35-hybrid',
    displayName: 'Qwen3-Next / Qwen3.5 / Qwen3.8 (Hybrid Gated-DeltaNet + Attention)',
    aliases: ['qwen3_next', 'qwen3next', 'qwen3_5', 'qwen35', 'qwen3_5_moe', 'qwen35moe', 'qwen3_5_text', 'qwen3_5_moe_text', 'qwen4exp', 'qwen4_exp', 'qwen4exp-mtp', 'clef'],
    category: 'hybrid-ssm',
    memoryModel: 'hybrid-interval',
    analyticalSupport: 'full',
    defaultFullAttentionRatio: 0.25,
    engines: { llamaCpp: 'supported', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
    notes: 'Hybrid linear-attention (Gated DeltaNet) + periodic full-attention layers (typically 1 in 4), cutting KV cache growth by ~4x.',
  },
  {
    family: 'lfm2',
    displayName: 'Liquid LFM2 / LFM2.5 / LFM3 (Hybrid Conv/SSM + Attention)',
    aliases: ['lfm2', 'lfm2_moe', 'lfm2moe', 'lfm2_vl', 'lfm3', 'minicpm_sala'],
    category: 'hybrid-ssm',
    memoryModel: 'hybrid-interval',
    analyticalSupport: 'full',
    defaultFullAttentionRatio: 0.375,
    engines: { llamaCpp: 'supported', vllm: 'experimental', comfyui: 'not-applicable', dedicated: 'not-applicable' },
    notes: 'Hybrid convolution + GQA architecture; only attention layers allocate growing KV cache.',
  },
  {
    family: 'jamba-bamba-nemotron-h',
    displayName: 'Jamba / Bamba / Zamba2 / Nemotron-H / StripedHyena / Granite Hybrid (SSM + Attention)',
    aliases: ['jamba', 'bamba', 'zamba', 'zamba2', 'stripedhyena', 'nemotron_h', 'nemotron_h_moe', 'nemotron_h_omni', 'nemotronh_nano_omni_reasoning_v3', 'granite_hybrid', 'granitemoehybrid', 'plamo2', 'plamo3', 'recurrent_gemma', 'griffin', 'minimax_text_01', 'falcon_h1'],
    category: 'hybrid-ssm',
    memoryModel: 'hybrid-interval',
    analyticalSupport: 'full',
    defaultFullAttentionRatio: 0.125,
    engines: { llamaCpp: 'supported', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
    notes: 'Hybrid Mamba/Hyena/SSM + periodic attention layers; only the attention subset grows KV cache with context.',
  },

  // ---- Multimodal Vision-Language Models (VLMs) ----
  {
    family: 'qwen-vl',
    displayName: 'Qwen2-VL / Qwen2.5-VL / Qwen3-VL / Qwen3-Omni (Multimodal VLM)',
    aliases: ['qwen2_vl', 'qwen2vl', 'qwen2_5_vl', 'qwen25vl', 'qwen2_5_vl_text', 'qwen3_vl', 'qwen3vl', 'qwen3_vl_text', 'qwen3_vl_moe', 'qwen2_5_omni', 'qwen3_omni_moe'],
    category: 'vlm-multimodal',
    memoryModel: 'standard-gqa',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'supported', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
    notes: 'Vision input in llama.cpp requires the matching mmproj file; vLLM runs end-to-end.',
  },
  {
    family: 'hyperclovax',
    displayName: 'NAVER HyperCLOVA X (Dense GQA / Vision VLM)',
    aliases: ['hyperclovax', 'hyperclovax_vision_v2', 'hcx-seed-think', 'hcx_seed_think'],
    category: 'vlm-multimodal',
    memoryModel: 'standard-gqa',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'supported', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
    notes: 'NAVER HyperCLOVA X SEED dense GQA family (optional vision encoder); standard GQA KV cache scaling up to 131K context.',
  },
  {
    family: 'llava-pixtral-internvl',
    displayName: 'LLaVA / Pixtral / InternVL / Molmo / SmolVLM / FastVLM / Florence2 / PaliGemma / PaddleOCR VLMs',
    aliases: ['llava', 'llava_llama', 'llava_mistral', 'llava_qwen2', 'ada_llava_llama', 'llava_next', 'llava_onevision', 'llavaonevision1_5_text', 'pixtral', 'internvl_chat', 'internlmxcomposer', 'internlmxcomposer2', 'interns1_pro_text', 'idefics2', 'idefics3', 'smolvlm', 'paligemma', 'mllama', 'molmo', 'molmo2', 'molmo2_text', 'molmo2_text_model', 'molmoact', 'molmoact2', 'molmoact2_text', 'phi3_v', 'phi4mm', 'phi4_multimodal', 'phi4-siglip', 'lamed_phi3', 'minicpmv', 'minicpmo', 'florence', 'florence2', 'glm4v', 'glm4v_moe_text', 'glm_ocr', 'kimi_vl', 'aya_vision', 'ernie4_5_moe_vl', 'aria_text', 'unlimited_ocr', 'hunyuan_vl', 'hunyuan_vl_mot', 'moondream1', 'moondream3', 'got', 'dots_ocr', 'llama_nemotron_nano_vl', 'nemotron_parse', 'vila', 'paddleocr', 'paddleocr_vl', 'paddleocr_vl_text', 'cosmos3_edge_text'],
    category: 'vlm-multimodal',
    memoryModel: 'standard-gqa',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'supported', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
    notes: 'Multimodal VLM; requires vision projector (mmproj) in llama.cpp or end-to-end serving in vLLM.',
  },
  {
    family: 'blip-vlm',
    displayName: 'BLIP / BLIP-2 / BLIP3o (Vision-Language Captioning & VQA)',
    aliases: ['blip', 'blip_text_model', 'blip_2', 'blip2', 'blip3o_qwen'],
    category: 'vlm-multimodal',
    memoryModel: 'standard-gqa',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'not-applicable', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'supported' },
    notes: 'Vision-language encoder-decoder / captioning VLM; typically runs via Transformers / ONNX / vLLM rather than llama.cpp.',
  },
  {
    family: 'vla-robotics',
    displayName: 'SmolVLA / OpenVLA / MolmoAct / GR00T / X-VLA / BitVLA (Vision-Language-Action Robotics)',
    aliases: ['smolvla', 'openvla', 'openvla_oft', 'molmoact_llm', 'gr00t_n1_5', 'gr00t_n1_6', 'gr00tn15', 'gr00tn16', 'gr00tn1d7', 'xvla', 'bitvla'],
    category: 'vlm-multimodal',
    memoryModel: 'standard-gqa',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'experimental', vllm: 'not-applicable', comfyui: 'not-applicable', dedicated: 'supported' },
    notes: 'Embodied Vision-Language-Action (VLA) policy model for robotics control; runs via LeRobot / PyTorch or specialized llama.cpp VLA forks.',
  },
  {
    family: 'diffusion-lm',
    displayName: 'LLaDA / LLaDA2-MoE / Dream (Masked Diffusion Language Models)',
    aliases: ['llada', 'llada2_moe', 'llada-moe', 'dream'],
    category: 'dense-transformer',
    memoryModel: 'standard-gqa',
    analyticalSupport: 'partial',
    engines: { llamaCpp: 'experimental', vllm: 'experimental', comfyui: 'not-applicable', dedicated: 'supported' },
    notes: 'Non-autoregressive masked diffusion language model: bidirectional block-denoising memory differs from standard autoregressive KV cache; verify runtime support.',
  },
  {
    family: 'dflash-speculative',
    displayName: 'DFlash / EAGLE-3 / MTP Speculative Draft Models',
    aliases: ['dflash', 'dflash-draft', 'eagle3draftmodel', 'eagle3speculator', 'dsparkdraftmodel', 'gemma4-assistant'],
    category: 'dense-transformer',
    memoryModel: 'standard-gqa',
    analyticalSupport: 'partial',
    engines: { llamaCpp: 'experimental', vllm: 'experimental', comfyui: 'not-applicable', dedicated: 'supported' },
    notes: 'Speculative decoding draft model: pair with its matching target LLM rather than running standalone for chat.',
  },
  {
    family: 'inkling-loop',
    displayName: 'Inkling / Inkling-2 (Looped Transformer MoE VLM)',
    aliases: ['inkling', 'inkling2', 'inkling2_loop', 'inkling2_loop_text'],
    category: 'vlm-multimodal',
    memoryModel: 'standard-gqa',
    analyticalSupport: 'partial',
    engines: { llamaCpp: 'experimental', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'not-applicable' },
    notes: 'Looped-layer MoE architecture; requires vLLM or ExLlamaV3 support.',
  },

  // ---- Encoder-Only Embeddings, Classifiers, Protein LMs & Time-Series ----
  {
    family: 'bert-roberta-encoder',
    displayName: 'BERT / RoBERTa / XLM-RoBERTa / DeBERTa / Longformer / ModernBERT / Jina / Nomic / CLAP / EmbeddingGemma / GLiClass / GLiNER',
    aliases: ['bert', 'roberta', 'xlm-roberta', 'xlm_roberta', 'xlmroberta', 'xlm', 'luke', 'megatron-bert', 'distilbert', 'albert', 'electra', 'mobilebert', 'flaubert', 'longformer', 'xlm-token', 'mono', 'deberta', 'deberta-v2', 'mpnet', 'camembert', 'modernbert', 'eurobert', 'neobert', 'ultrabert', 'big_bird', 'xmod', 'canine', 'dpr', 'clap', 'clap_text_model', 'molformer', 'gemma-embedding', 'nomic_bert', 'nomic-bert', 'nomic-bert-moe', 'new', 'jina_bert', 'jina-bert-v2', 'jina_embeddings_v3', 'jina-v3-mlx', 'jina_embeddings_v5', 'jinaembeddingsv5omnimodel', 'hf_colbert', 'provence', 'bidir_mistral', 'bidirectional_pplx_qwen3', 'cost_wise_gemma', 't5gemma2', 't5gemma2_decoder', 'llama_nemotron_vl_rerank', 'model2vec', 'model2vec-onnx', 'gte', 'e5', 't5encoder', 'llama_bidirec', 'gliclass', 'gliner', 'gliner2', 'cxr-bert', 'cxrbertmodel'],
    category: 'encoder-only',
    memoryModel: 'fixed-encoder',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'supported', vllm: 'supported', comfyui: 'not-applicable', dedicated: 'supported' },
    notes: 'Bidirectional encoder for embeddings/reranking/classification; no autoregressive KV cache growth.',
  },
  {
    family: 'layoutlm-doc',
    displayName: 'LayoutLM / LayoutLMv2 / LayoutLMv3 / Donut / Pix2Struct / TrOCR (Document AI Encoders)',
    aliases: ['layoutlm', 'layoutlmv2', 'layoutlmv3', 'donut', 'pix2struct', 'pix2struct_text_model', 'trocr'],
    category: 'encoder-only',
    memoryModel: 'fixed-encoder',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'not-applicable', vllm: 'not-applicable', comfyui: 'not-applicable', dedicated: 'supported' },
    notes: 'Document understanding & OCR encoder/encoder-decoder (LayoutLM / Donut / Pix2Struct / TrOCR): runs via PyTorch, Transformers, or ONNX Runtime.',
  },
  {
    family: 'seq2seq-nlp',
    displayName: 'MarianMT (OPUS-MT) / Pegasus / LED / LongT5 / FSMT / IndicTrans / NLLB (Seq2Seq Translation & Summarization)',
    aliases: ['marian', 'pegasus', 'led', 'longt5', 'bigbird_pegasus', 'fsmt', 'indictrans', 'nllb'],
    category: 'encoder-only',
    memoryModel: 'fixed-encoder',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'not-applicable', vllm: 'not-applicable', comfyui: 'not-applicable', dedicated: 'supported' },
    notes: 'Encoder-decoder Seq2Seq translation/summarization model (MarianMT / Pegasus / LED / LongT5 / FSMT / IndicTrans / NLLB); runs via Transformers, CTranslate2, or ONNX Runtime.',
  },
  {
    family: 'esm-protein',
    displayName: 'ESM / ESM-2 / ESMC / ProteinGLM (Protein Sequence Language Model)',
    aliases: ['esm', 'esmc', 'proteinglm', 'nv_esm', 'fast_esm'],
    category: 'encoder-only',
    memoryModel: 'fixed-encoder',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'not-applicable', vllm: 'not-applicable', comfyui: 'not-applicable', dedicated: 'supported' },
    notes: 'Protein language model encoder (Meta/Biohub/NVIDIA ESM-2): runs via PyTorch / Transformers rather than a chat LLM server.',
  },
  {
    family: 'timeseries-foundation',
    displayName: 'TimesFM / Moirai / IBM Granite Time-Series (TinyTimeMixer / PatchTST / TSPulse)',
    aliases: ['timesfm', 'timesfm2_5', 'timesfm25', 'timesfm3', 'timesfm3_0', 'moirai', 'moirai2', 'tinytimemixer', 'patchtst_fm', 'tspulse'],
    category: 'encoder-only',
    memoryModel: 'fixed-encoder',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'not-applicable', vllm: 'not-applicable', comfyui: 'not-applicable', dedicated: 'supported' },
    notes: 'Time-series forecasting foundation model: runs via PyTorch / TimesFM / uni2ts / granite-tsfm rather than an LLM server.',
  },

  // ---- Vision-Only Encoders (Component / Feature Extraction) ----
  {
    family: 'prithvi-geospatial',
    displayName: 'IBM-NASA Prithvi (Earth-Observation Geospatial Vision MAE)',
    aliases: ['prithvigeospatialmae', 'terratorch', 'vit_mae'],
    category: 'vision-encoder',
    memoryModel: 'fixed-encoder',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'not-applicable', vllm: 'not-applicable', comfyui: 'not-applicable', dedicated: 'supported' },
    notes: 'Earth-observation masked autoencoder (TerraTorch / PyTorch) for satellite imagery tasks rather than an LLM server.',
  },
  {
    family: 'vision-encoder',
    displayName: 'CLIP / SigLIP / ViT / DINOv2 / C-RADIO / SAM / DETR / YOLO / BiRefNet / Sapiens2 / ResNet / BEiT / DepthAnything',
    aliases: ['clip', 'clip_vision_model', 'clip_text_model', 'clipseg_text_model', 'jina_clip_text', 'chinese_clip_text_model', 'm_clip', 'm-clip', 'siglip', 'siglip2', 'siglip_vision_model', 'siglip_text_model', 'owlvit', 'owlvit_text_model', 'owlv2', 'owlv2_text_model', 'vit', 'vitmatte', 'vitpose', 'beit', 'cvt', 'mobilevit', 'mobilenet_v1', 'mobilenet_v2', 'resnet', 'dinov2', 'dinov2_with_registers', 'dinov3_vit', 'radiomodel', 'theiamodel', 'swin', 'swinv2', 'swin2sr', 'upernet', 'oneformer', 'convnext', 'convnextv2', 'efficientnet', 'eva02', 'sam', 'sam2', 'sam2_video', 'evf', 'mask2former', 'segformer', 'birefnet', 'isnet', 'eomt', 'eomt_dinov3', 'detr', 'conditional_detr', 'deformable_detr', 'dab-detr', 'rf_detr', 'rt_detr', 'rt_detr_v2', 'd_fine', 'table-transformer', 'yolos', 'v8', 'ssd', 'depth_anything', 'depth_anything_v2', 'video_depth_anything', 'prompt_depth_anything', 'depth_pro_2', 'depthpro2', 'glpn', 'zoedepth', 'tipsv2_dpt', 'sapiens2', 'dpt', 'mambavision', 'pixtral_large4_vision', 'cosmos-embed1'],
    category: 'vision-encoder',
    memoryModel: 'fixed-encoder',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'not-applicable', vllm: 'not-applicable', comfyui: 'not-applicable', dedicated: 'supported' },
    notes: 'Vision encoder / perception backbone: runs via PyTorch, Transformers, or ONNX Runtime rather than an LLM server.',
  },

  // ---- Image Diffusion & Flow Matching Pipelines ----
  {
    family: 'flux',
    displayName: 'FLUX.1 / FLUX.2 (Flow-Matching DiT)',
    aliases: ['fluxpipeline', 'fluxfillpipeline', 'fluxkontextpipeline', 'flux2pipeline', 'flux2-klein-4b', 'flux'],
    category: 'diffusion-image',
    memoryModel: 'diffusion-activation',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'not-applicable', vllm: 'not-applicable', comfyui: 'supported', dedicated: 'supported' },
  },
  {
    family: 'sdxl',
    displayName: 'Stable Diffusion XL / SD 1.5 / SD 2.1 (UNet Diffusion)',
    aliases: ['stablediffusionxlpipeline', 'stablediffusionxlimg2imgpipeline', 'stablediffusionpipeline', 'stablediffusioninpaintpipeline', 'latentconsistencymodelpipeline'],
    category: 'diffusion-image',
    memoryModel: 'diffusion-activation',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'not-applicable', vllm: 'not-applicable', comfyui: 'supported', dedicated: 'supported' },
  },
  {
    family: 'sd3-qwen-image-zimage',
    displayName: 'SD 3 / 3.5 / HiDream / Chroma / PixArt / HunyuanImage / Qwen-Image / ERNIE-Image / MOSS / Z-Image / MiniMax-H3',
    aliases: ['stablediffusion3pipeline', 'stablecascadedecoderpipeline', 'chromapipeline', 'mossimagepipeline', 'moss_image', 'mageflowpipeline', 'ernieimagepipeline', 'glmimagepipeline', 'krea2', 'krea2pipeline', 'pixartalphapipeline', 'pixartsigmapipeline', 'hunyuanditpipeline', 'hunyuanimagepipeline', 'hunyuan_image_3_moe', 'bailing_moe_v2', 'sanapipeline', 'qwenimagepipeline', 'qwenimage21pipeline', 'qwenimageeditpipeline', 'qwenimageeditpluspipeline', 'qwen_image', 'qwen_image21', 'minimax_h3', 'custom_minimax_h3', 'minimaxh3imagepipeline', 'minimaxh3modularpipeline', 'hidream', 'hidream_o1', 'hidreamimagepipeline', 'hidreamimageeditingpipeline', 'auraflowpipeline', 'kolorspipeline', 'lumina2pipeline', 'lumina2', 'zimagepipeline', 'omnigenpipeline'],
    category: 'diffusion-image',
    memoryModel: 'diffusion-activation',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'not-applicable', vllm: 'not-applicable', comfyui: 'supported', dedicated: 'supported' },
  },
  {
    family: 'mesh3d-diffusion',
    displayName: 'TRELLIS / TRELLIS.2 / Hunyuan3D (3D Asset Generation Diffusion)',
    aliases: ['trellis2-ss-dec', 'trellis2-shape-enc', 'trellis2imageto3dpipeline', 'hunyuan3d_2_1', 'hunyuan3d-2.1', 'hunyuan3dimageto3dpipeline', 'hunyuan3dpaintpipeline'],
    category: 'diffusion-image',
    memoryModel: 'diffusion-activation',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'not-applicable', vllm: 'not-applicable', comfyui: 'supported', dedicated: 'supported' },
    notes: '3D mesh/texture generation pipeline (TRELLIS / Hunyuan3D); runs via ComfyUI 3D nodes or dedicated PyTorch/MLX pipelines rather than an LLM server.',
  },

  // ---- Video Diffusion Pipelines ----
  {
    family: 'video-diffusion',
    displayName: 'Wan2.1 / Wan2.2 / HunyuanVideo 1.5 / SkyReels / LTX-Video / LTX-2 / CogVideoX / Allegro / StepVideo / Mochi / Cosmos',
    aliases: ['wan', 'wanpipeline', 'wanimagetovideopipeline', 'wan_video_dit', 't2v', 'i2v', 's2v', 'ti2v', 'vace', 'flf2v', 'audiovideo', 'text-to-video', 'moe_video_dit', 'hunyuanvideopipeline', 'hunyuanvideo15pipeline', 'hunyuanvideo15imagetovideopipeline', 'hyvid', 'ltxpipeline', 'ltx2pipeline', 'ltx2', 'ltximagetovideopipeline', 'ltxconditionpipeline', 'ltxv', 'cogvideoxpipeline', 'cogvideoximagetovideopipeline', 'cogvideox-fun-inpaint', 'allegropipeline', 'stepvideopipeline', 'contentvpipeline', 'i2vgenxlpipeline', 'hotshotxlpipeline', 'heliospipeline', 'heliospyramidpipeline', 'motifvideopipeline', 'kandinsky_cross_dit', 'anyflowpipeline', 'texttovideosdpipeline', 'pyramid_flow', 'mochipipeline', 'cosmospipeline', 'stablevideodiffusionpipeline', 'animatediffpipeline', 'skyreelspipeline', 'skyreelsv2diffusionforcingpipeline', 'skyreelsv2imagetovideopipeline', 'framepackpipeline'],
    category: 'diffusion-video',
    memoryModel: 'diffusion-activation',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'not-applicable', vllm: 'not-applicable', comfyui: 'supported', dedicated: 'supported' },
    notes: 'Video diffusion memory scales steeply with resolution and frame count; ComfyUI --enable-dynamic-vram --fast-disk recommended when VRAM is tight.',
  },

  // ---- Speech Recognition (ASR), VAD & Diarization ----
  {
    family: 'whisper-asr',
    displayName: 'Whisper / WavLM / Moonshine / Parakeet / Voxtral / Kyutai-STT / Qwen3-ASR / Cohere-ASR / Granite-Speech (ASR/VAD)',
    aliases: ['whisper', 'wav2vec2', 'wav2vec2-bert', 'wavlm', 'wavlm_speaker_verification', 'wavlmbertforsequenceclassification', 'hubert', 'data2vec-audio', 'calmos', 'ced', 'unispeech', 'speech_to_text', 'moonshine', 'moonshine_streaming', 'seamless_m4t', 'seamless_m4t_v2', 'parakeet', 'parakeet_ctc', 'parakeet_rnnt', 'parakeet_tdt', 'parakeet_tdt_five_value', 'fastconformer', 'fastconformer_rnnt', 'hybrid_tdt_ctc', 'nemo_conformer_tdt', 'asr', 'stt', 'canary', 'sensevoice', 'gigaam', 'omnilingual_asr_ctc', 'qwen2_audio', 'qwen3_asr', 'cohere_asr', 'sortformer', 'nemotron3_diarization', 'pyannote', 'silero', 'silero_vad_v5_coreml', 'wespeaker-resnet', 'granite_speech', 'granite_speech5_ctc', 'voxtral', 'voxtral4b', 'voxtral_realtime'],
    category: 'asr-speech',
    memoryModel: 'audio-fixed',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'not-applicable', vllm: 'not-applicable', comfyui: 'not-applicable', dedicated: 'supported' },
  },

  // ---- Text-to-Speech (TTS) & Audio/Music Generation ----
  {
    family: 'tts-audio',
    displayName: 'Kokoro / Chatterbox / CosyVoice / VibeVoice / Voxtral-TTS / Fish-Speech / Parler / Orpheus / Magpie / Qwen3-TTS / ACE-Step',
    aliases: ['bark', 'vits', 'speecht5', 'speecht5-tts', 'loom-speecht5', 'hifigan', 'orpheus', 'qwen3_tts', 'voxcpm2', 'deepfilternet3', 'supertonic_3', 'liquid_codec', 'audio-spectrogram-transformer', 'parler_tts', 'parler_tts_decoder', 'musicgen', 'ac_musicgen_lm', 'musicgen_melody', 'audioldm', 'audioldm2', 'encodec', 'loom-encodec', 'vocos_encodec', 'dac', 'kokoro', 'kokoro_voice', 'style_text_to_speech_2', 'csm', 'dia', 'loom-dia', 'magpietts', 'vibevoice', 'vibevoice_streaming', 'voxtral_tts', 'cosyvoice2', 'cosyvoice3', 'cosyvoice3-2512', 'cosyvoice3-s3tok', 'text-to-speech', 'tts', 'dual_ar', 'fish_qwen3', 'fish-speech', 'fish_omni_text', 'chatterbox', 'chatterbox_turbo', 'chatterbox_s3gen', 'chatterbox_s3g', 'f5_tts', 'spark_tts', 'oute_tts', 'mimi', 'snac', 'audiocpp', 'yue2', 'mert2', 'acestep', 'acesteppipeline', 'acestep-dit', 'acestep-vae', 'mm3-dit', 'breeze-tts-2', 'higgs_tts', 'higgs_audio_v2', 'moss_tts_nano', 'sanotts', 'qwen3-tts-tokenizer', 'zonos2', 'zonos3_steer'],
    category: 'tts-audio',
    memoryModel: 'audio-fixed',
    analyticalSupport: 'full',
    engines: { llamaCpp: 'not-applicable', vllm: 'not-applicable', comfyui: 'not-applicable', dedicated: 'supported' },
  },
]);

const compactKey = (s: string) => s.toLowerCase().replace(/[-_\s]/g, '');

const ALIAS_INDEX = new Map<string, ArchProfile>();
const COMPACT_INDEX = new Map<string, ArchProfile>();
for (const profile of ARCH_KB) {
  ALIAS_INDEX.set(profile.family.toLowerCase(), profile);
  COMPACT_INDEX.set(compactKey(profile.family), profile);
  for (const alias of profile.aliases) {
    ALIAS_INDEX.set(alias.toLowerCase(), profile);
    COMPACT_INDEX.set(compactKey(alias), profile);
  }
}

/** Normalize raw architecture strings (HF model_type, GGUF general.architecture, Diffusers _class_name) and resolve KB profile. */
export function normalizeArchKey(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  return trimmed || null;
}

export function lookupArchitecture(raw: string | null | undefined): ArchProfile | null {
  const key = normalizeArchKey(raw);
  if (!key) return null;
  const direct = ALIAS_INDEX.get(key) ?? COMPACT_INDEX.get(compactKey(key));
  if (direct) return direct;
  // Strip common HF class/sub-config suffixes (e.g. "Qwen2ForCausalLM", "qwen4_exp_text", "florence2_language")
  const stripped = key
    .replace(/for(causallm|conditionalgeneration|sequenceclassification|tokenclassification|maskedlm|imageclassification|speechseq2seq)$/i, '')
    .replace(/[_-]?(text_model|vision_model|text|language|model|pipeline)$/i, '');
  if (stripped) {
    const hit = ALIAS_INDEX.get(stripped) ?? COMPACT_INDEX.get(compactKey(stripped));
    if (hit) return hit;
  }
  // Prefix/substring fallback for versioned Diffusers pipelines (e.g. "Wan22Pipeline", "FluxKontextDevPipeline")
  if (/^flux/i.test(key) && key.includes('pipeline')) return ALIAS_INDEX.get('flux') ?? null;
  if (/^wan/i.test(key) && key.includes('pipeline')) return ALIAS_INDEX.get('video-diffusion') ?? null;
  if (/stablediffusionxl|sdxl/i.test(key)) return ALIAS_INDEX.get('sdxl') ?? null;
  if (/stablediffusion3|sd3/i.test(key)) return ALIAS_INDEX.get('sd3-qwen-image-zimage') ?? null;
  if (/stablediffusion/i.test(key)) return ALIAS_INDEX.get('sdxl') ?? null;
  return null;
}

export function listKnownArchFamilies(): readonly ArchProfile[] {
  return ARCH_KB;
}

/**
 * Five-tier production knowledge taxonomy distinguishing verified runtime execution, analytical readiness,
 * specialized/partial modeling, unknown/experimental architectures, and non-standalone repositories.
 */
export type ArchKnowledgeTier =
  | 'benchmark-validated'
  | 'analytical-supported'
  | 'specialized-modeling'
  | 'unknown-experimental'
  | 'non-standalone';

export function classifyArchKnowledgeTier(input: {
  archProfile: ArchProfile | null;
  nonStandalone?: boolean;
  hasVerifiedExecution?: boolean;
}): ArchKnowledgeTier {
  if (input.nonStandalone) return 'non-standalone';
  if (input.hasVerifiedExecution) return 'benchmark-validated';
  if (!input.archProfile) return 'unknown-experimental';
  if (input.archProfile.analyticalSupport === 'partial') return 'specialized-modeling';
  if (input.archProfile.analyticalSupport === 'unsupported') return 'unknown-experimental';
  return 'analytical-supported';
}
