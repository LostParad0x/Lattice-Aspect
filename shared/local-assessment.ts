import type { ArchKnowledgeTier } from './local-arch-kb.js';
import type { HardwareProfile } from './local-hardware.js';
import { planFlashAttention } from './local-calibration-runs.js';
import {
  EVIDENCE_LEVEL_LABEL,
  analyzeHuggingFaceRepo,
  quantVariantMatches,
  type AnalyzeRepoOptions,
  type EvidenceLevel,
  type HardwareFitStatus,
  type HfRepoInspection,
  type ModelPageAssessment,
  type RepoDependency,
} from './local-hf-analyzer.js';
import {
  gpuMatchesCard,
  headlineMetrics,
  type BenchmarkRecord,
  type IntelBackend,
  type IntelExecution,
  type IntelRuntimeEngine,
} from './local-intelligence.js';

/**
 * User-Facing Hardware Assessment & Evidence Contract for Lattice Aspect (Phase C, 2026-11-23).
 *
 * Translates raw ModelPageAssessment + BenchmarkRecord evidence into the three plain-English questions
 * a user actually asks in the Local AI Cockpit:
 *   1. Can I run it? (6 clear verdicts + orthogonal failureCategory so unfamiliar != unsupported)
 *   2. How should I run it? (recommended engine/backend/quant/context/memory + ranked configurationOptions)
 *   3. How well will it run? (verified exact measurement vs comparable hardware vs explicit unknown — never fabricated)
 *
 * Pure, zero external dependencies, zero network calls.
 */

export type UserVerdict =
  | 'verified-working'
  | 'measured-same-card'
  | 'likely-compatible'
  | 'compatible-with-changes'
  | 'unsupported-runtime'
  | 'insufficient-resources'
  | 'unknown-missing-evidence';

export const USER_VERDICT_LABEL: Readonly<Record<UserVerdict, string>> = Object.freeze({
  'verified-working': 'Verified working on this PC',
  'measured-same-card': 'Measured on the same card elsewhere',
  'likely-compatible': 'Likely compatible, not yet tested',
  'compatible-with-changes': 'Compatible with configuration changes or offloading',
  'unsupported-runtime': 'Unsupported by the selected runtime',
  'insufficient-resources': 'Insufficient resources',
  'unknown-missing-evidence': 'Unknown due to missing evidence',
});

export type FailureCategory =
  | 'none'
  | 'unknown-architecture'
  | 'missing-metadata'
  | 'unsupported-runtime'
  | 'insufficient-memory'
  | 'non-standalone'
  | 'gated-access'
  | 'unavailable-or-offline';

export type AssessmentCacheStatus =
  | 'live'
  | 'cached-fresh'
  | 'cached-offline-stale'
  | 'unavailable';

export interface ConfigurationOption {
  kind:
    | 'kv-quantization'
    | 'lower-context'
    | 'smaller-quantization'
    | 'switch-backend'
    | 'lower-ubatch'
    | 'multi-gpu-split'
    | 'cpu-offload'
    | 'runtime-setup'
    | 'format-alternative';
  label: string;
  detail: string;
  resultingFit: HardwareFitStatus;
  estimatedVramGiB: number | null;
  suggestedQuantization?: string;
  suggestedContextTokens?: number;
  suggestedKvCacheType?: string;
  suggestedBackend?: IntelBackend;
  suggestedUBatchSize?: number;
}

export interface ExactPerformanceEvidence {
  recordId: string;
  decodeTokPerSec: number | null;
  prefillTokPerSec: number | null;
  ttftSeconds: number | null;
  peakVramGiB: number | null;
  servedContextTokens: number;
  runtimeSummary: string;
  sourceName: string;
  sourceUrl?: string;
  recordedAt?: string;
  evidenceTier: 'first-party-local' | 'shipped-catalog' | 'published-benchmark' | 'community-verified';
}

export interface ComparablePerformanceEvidence {
  gpuName: string;
  /** It ran on this PC's kind of card, set up differently; never said to be another card. */
  sameCard: boolean;
  /** The build that ran, when it is not the one assessed; null when it is. */
  otherBuild: string | null;
  vramGiB: number;
  decodeTokPerSec: number | null;
  prefillTokPerSec: number | null;
  runtimeSummary: string;
  differingAxes: string[];
  sourceName: string;
  sourceUrl?: string;
  recordedAt?: string;
}

export interface EvidenceDiscrepancyNote {
  verifiedOutcome: string;
  analyticalFit: HardwareFitStatus;
  analyticalEstimateGiB: number | null;
  measuredVramGiB: number | null;
  recordId: string;
  summary: string;
}

export interface UserModelAssessment {
  canRun: {
    verdict: UserVerdict;
    label: string;
    headline: string;
    explanation: string;
    failureCategory: FailureCategory;
    /** True when the architecture is unrecognized in the KB (never silently collapsed into unsupported-runtime). */
    isUnfamiliarArchitecture: boolean;
  };
  howToRun: {
    recommendedEngine: IntelRuntimeEngine | null;
    recommendedBackend: IntelBackend | null;
    recommendedExecution: IntelExecution | null;
    recommendedQuantization: string | null;
    availableQuantizations: string[];
    requestedContextTokens: number;
    supportedContextTokens: number | null;
    kvCacheType: string;
    uBatchSize: number;
    flashAttention: 'on' | 'off' | 'auto';
    expectedMemory: {
      weightsGiB: number | null;
      totalMinGiB: number | null;
      totalMaxGiB: number | null;
      /** Exact peak VRAM measured by the matched benchmark record (null unless an exact matching record reported it; H1). */
      measuredPeakVramGiB: number | null;
      availableVramGiB: number | null;
      unifiedMemory: boolean;
      /** 'measured' ONLY when totalMinGiB/totalMaxGiB reflect a matched measured VRAM figure; analytical totals always report 'estimated' (H1). */
      basis: 'measured' | 'estimated' | 'unknown';
      lines: string[];
    };
    dependencies: RepoDependency[];
    constraintsAndRisks: string[];
    configurationOptions: ConfigurationOption[];
  };
  howWell: {
    tier: 'verified-exact' | 'published-exact' | 'comparable-hardware' | 'unknown';
    headline: string;
    exactMeasured: ExactPerformanceEvidence | null;
    comparableEvidence: ComparablePerformanceEvidence | null;
    discrepancyNote: EvidenceDiscrepancyNote | null;
  };
  provenance: {
    repo: string;
    sha: string | null;
    revision?: string;
    cacheStatus: AssessmentCacheStatus;
    cachedAt?: string;
    offlineNotice?: string;
    archFamily: string | null;
    architecture: string | null;
    archKnowledgeTier: ArchKnowledgeTier;
    evidenceLevel: EvidenceLevel;
    evidenceLevelLabel: string;
    metadataSources: string[];
    missingEvidence: string[];
    metadataConflicts: string[];
    rawAssessment: ModelPageAssessment | null;
  };
}

export interface BuildUserAssessmentMeta {
  cacheStatus?: AssessmentCacheStatus;
  cachedAt?: string;
  revision?: string;
  offlineNotice?: string;
  metadataSources?: string[];
  requestedOptions?: AnalyzeRepoOptions;
}

function highestFittingContext(assessment: ModelPageAssessment): number | null {
  const fitting = assessment.contextAssessments
    .filter((c) => c.hardwareFit === 'gpu-resident' || c.hardwareFit === 'multi-gpu-split' || c.hardwareFit === 'ram-only')
    .map((c) => c.contextTokens)
    .sort((a, b) => b - a);
  return fitting[0] ?? null;
}

/**
 * Resolve ONLY the exact BenchmarkRecord.id matched by analyzeHuggingFaceRepo (H1).
 * Never re-picks by sourceName or takes matching[0], preventing another GPU's or another context window's
 * measurement from being shown as measured on this setup.
 */
function pickExactAndComparableBenchmarks(
  assessment: ModelPageAssessment,
  benchmarks: readonly BenchmarkRecord[],
): { exact: BenchmarkRecord | null; comparable: BenchmarkRecord | null } {
  const matchedId = assessment.performance.matchedRecordId ?? null;
  if (!matchedId || assessment.performance.status === 'unknown') return { exact: null, comparable: null };
  const record = benchmarks.find((b) => b.id === matchedId) ?? null;
  if (!record) return { exact: null, comparable: null };
  if (assessment.performance.status === 'verified' || assessment.performance.status === 'published') {
    return { exact: record, comparable: null };
  }
  if (assessment.performance.status === 'comparable-hardware') {
    return { exact: null, comparable: record };
  }
  return { exact: null, comparable: null };
}

function buildConfigurationOptions(
  inspection: HfRepoInspection,
  hardware: HardwareProfile | null,
  benchmarks: readonly BenchmarkRecord[],
  base: ModelPageAssessment,
  opts: AnalyzeRepoOptions,
): ConfigurationOption[] {
  const options: ConfigurationOption[] = [];
  if (!hardware || base.role === 'lora-adapter' || base.role === 'component-only') return options;

  const requestedCtx = opts.requestedContextTokens ?? (base.role === 'embedding' || base.role === 'reranker' ? 8192 : 131072);
  const currentKv = (opts.kvCacheType ?? 'f16').toLowerCase();
  const currentUb = opts.uBatchSize ?? 512;
  const needsHelp = base.hardwareFit.status !== 'gpu-resident'
    || base.runtimeSupport.status === 'conditional-setup'
    || base.caveats.some((c) => /tight|oom/i.test(c));

  if (!needsHelp) return options;

  // 1. Try quantized KV cache (q8_0, then q4_0) when running LLM/VLM with f16 KV
  if ((base.role === 'llm' || base.role === 'multimodal-vlm') && currentKv === 'f16') {
    for (const kv of ['q8_0', 'q4_0'] as const) {
      const alt = analyzeHuggingFaceRepo(inspection, hardware, benchmarks, { ...opts, kvCacheType: kv, requestedContextTokens: requestedCtx, contextWindows: [requestedCtx] });
      if (alt.hardwareFit.status === 'gpu-resident' && (base.hardwareFit.status !== 'gpu-resident' || (alt.hardwareFit.estimatedVramGiBMax ?? 999) < (base.hardwareFit.estimatedVramGiBMax ?? 999) - 1)) {
        const saved = base.hardwareFit.estimatedVramGiBMax !== null && alt.hardwareFit.estimatedVramGiBMax !== null
          ? Number((base.hardwareFit.estimatedVramGiBMax - alt.hardwareFit.estimatedVramGiBMax).toFixed(1))
          : null;
        options.push({
          kind: 'kv-quantization',
          label: `Use ${kv.toUpperCase()} KV cache${saved && saved > 0 ? ` (saves ~${saved} GiB)` : ''}`,
          detail: `Fits GPU-resident at ${requestedCtx.toLocaleString('en-US')} tokens (~${alt.hardwareFit.estimatedVramGiBMax ?? '?'} GiB) using --cache-type-k ${kv} --cache-type-v ${kv}.`,
          resultingFit: alt.hardwareFit.status,
          estimatedVramGiB: alt.hardwareFit.estimatedVramGiBMax,
          suggestedKvCacheType: kv,
        });
        break;
      }
    }
  }

  // 2. Try lower context window if current context overflows
  if ((base.role === 'llm' || base.role === 'multimodal-vlm') && base.hardwareFit.status !== 'gpu-resident') {
    const candidates = [65536, 32768, 16384, 8192, 4096].filter((c) => c < requestedCtx);
    for (const ctx of candidates) {
      const alt = analyzeHuggingFaceRepo(inspection, hardware, benchmarks, { ...opts, requestedContextTokens: ctx, contextWindows: [ctx] });
      if (alt.hardwareFit.status === 'gpu-resident') {
        options.push({
          kind: 'lower-context',
          label: `Lower context window to ${ctx.toLocaleString('en-US')} tokens`,
          detail: `Fits GPU-resident (~${alt.hardwareFit.estimatedVramGiBMax ?? '?'} GiB) without changing quantization.`,
          resultingFit: alt.hardwareFit.status,
          estimatedVramGiB: alt.hardwareFit.estimatedVramGiBMax,
          suggestedContextTokens: ctx,
        });
        break;
      }
    }
  }

  // 3. Try smaller available GGUF quantization if available
  if (base.format === 'gguf' && base.availableQuantizations.length > 1 && base.hardwareFit.status !== 'gpu-resident') {
    const others = base.availableQuantizations.filter((q) => q.toLowerCase() !== (base.recommendedQuantization ?? '').toLowerCase());
    let bestSmall: { quant: string; est: number; fit: HardwareFitStatus } | null = null;
    for (const q of others.slice(0, 12)) {
      const alt = analyzeHuggingFaceRepo(inspection, hardware, benchmarks, { ...opts, requestedQuantization: q, requestedContextTokens: requestedCtx, contextWindows: [requestedCtx] });
      if (alt.hardwareFit.status === 'gpu-resident' && alt.hardwareFit.estimatedVramGiBMax !== null) {
        if (!bestSmall || alt.hardwareFit.estimatedVramGiBMax > bestSmall.est) {
          bestSmall = { quant: q, est: alt.hardwareFit.estimatedVramGiBMax, fit: alt.hardwareFit.status };
        }
      }
    }
    if (bestSmall) {
      options.push({
        kind: 'smaller-quantization',
        label: `Switch quantization to ${bestSmall.quant}`,
        detail: `Fits GPU-resident at ${requestedCtx.toLocaleString('en-US')} tokens (~${bestSmall.est} GiB).`,
        resultingFit: bestSmall.fit,
        estimatedVramGiB: bestSmall.est,
        suggestedQuantization: bestSmall.quant,
      });
    }
  }

  // 4. Unified-memory ROCm tight/OOM guidance: lower micro-batch (-ub 512) and/or Vulkan RADV
  if (base.targetGpu?.unifiedMemory && (base.runtimeSupport.recommendedBackend === 'rocm' || base.runtimeSupport.recommendedBackend === 'hip')) {
    if (currentUb > 512) {
      const altUb = analyzeHuggingFaceRepo(inspection, hardware, benchmarks, { ...opts, uBatchSize: 512, requestedContextTokens: requestedCtx, contextWindows: [requestedCtx] });
      if (altUb.hardwareFit.status === 'gpu-resident') {
        options.push({
          kind: 'lower-ubatch',
          label: 'Lower micro-batch size to -ub 512',
          detail: `Reduces unified-memory prefill/MoE compute scratch (~${altUb.hardwareFit.estimatedVramGiBMax ?? '?'} GiB vs ${base.hardwareFit.estimatedVramGiBMax ?? '?'} GiB at -ub ${currentUb}).`,
          resultingFit: altUb.hardwareFit.status,
          estimatedVramGiB: altUb.hardwareFit.estimatedVramGiBMax,
          suggestedUBatchSize: 512,
        });
      }
    }
    const altVk = analyzeHuggingFaceRepo(inspection, hardware, benchmarks, { ...opts, requestedBackend: 'vulkan', uBatchSize: 512, requestedContextTokens: requestedCtx, contextWindows: [requestedCtx] });
    if (altVk.hardwareFit.status === 'gpu-resident') {
      options.push({
        kind: 'switch-backend',
        label: 'Switch backend to Vulkan (Mesa RADV) with -ub 512',
        detail: `Lower unified-memory runtime overhead (~${altVk.hardwareFit.estimatedVramGiBMax ?? '?'} GiB); avoids ROCm hipBLASLt workspace pressure.`,
        resultingFit: altVk.hardwareFit.status,
        estimatedVramGiB: altVk.hardwareFit.estimatedVramGiBMax,
        suggestedBackend: 'vulkan',
        suggestedUBatchSize: 512,
      });
    }
  }

  // 5. Windows AMD HIP -> Vulkan zero-SDK option
  if (hardware.platform === 'win32' && base.runtimeSupport.recommendedEngine === 'llama-cpp' && (base.runtimeSupport.recommendedBackend === 'hip' || base.runtimeSupport.recommendedBackend === 'rocm')) {
    options.push({
      kind: 'switch-backend',
      label: 'Use Vulkan backend on Windows (no HIP SDK required)',
      detail: 'Avoids AMD HIP SDK (hipblas.dll) prerequisite on Windows while keeping native GPU acceleration.',
      resultingFit: base.hardwareFit.status,
      estimatedVramGiB: base.hardwareFit.estimatedVramGiBMax,
      suggestedBackend: 'vulkan',
    });
  }

  // 6. Multi-GPU split if user has 2+ discrete GPUs and split was not yet enabled
  const discreteCount = hardware.gpus.filter((g) => g.integrated.value !== true).length;
  if (discreteCount >= 2 && !opts.allowMultiGpuSplit && base.hardwareFit.status !== 'gpu-resident' && base.hardwareFit.status !== 'multi-gpu-split') {
    const altMulti = analyzeHuggingFaceRepo(inspection, hardware, benchmarks, { ...opts, allowMultiGpuSplit: true, requestedContextTokens: requestedCtx, contextWindows: [requestedCtx] });
    if (altMulti.hardwareFit.status === 'multi-gpu-split') {
      options.push({
        kind: 'multi-gpu-split',
        label: `Split layers across ${discreteCount} GPUs`,
        detail: `Fits across combined discrete GPU VRAM (~${altMulti.hardwareFit.estimatedVramGiBMax ?? '?'} GiB including multi-GPU overhead).`,
        resultingFit: 'multi-gpu-split',
        estimatedVramGiB: altMulti.hardwareFit.estimatedVramGiBMax,
      });
    }
  }

  // 7. Windows Safetensors -> GGUF alternative
  if (hardware.platform === 'win32' && (base.format === 'safetensors-transformers' || base.format === 'quantized-vllm')) {
    options.push({
      kind: 'format-alternative',
      label: 'Look for a GGUF conversion for native Windows execution',
      detail: 'Native Windows llama.cpp runs GGUF directly without WSL2 + Docker Desktop GPU passthrough.',
      resultingFit: base.hardwareFit.status,
      estimatedVramGiB: base.hardwareFit.estimatedVramGiBMax,
    });
  }

  // 8. CPU offload option if currently offloading
  if (base.hardwareFit.status === 'cpu-offload') {
    options.push({
      kind: 'cpu-offload',
      label: base.hardwareFit.practicallyUsable ? 'Run with partial CPU layer offloading' : 'CPU offloading possible but expect slow decode',
      detail: base.isMoe
        ? 'Mixture-of-Experts models tolerate partial expert offloading to system RAM better than dense models.'
        : 'Dense model exceeds VRAM; offloading layers to system RAM will reduce token generation speed significantly.',
      resultingFit: 'cpu-offload',
      estimatedVramGiB: base.hardwareFit.estimatedVramGiBMax,
    });
  }

  return options;
}

/**
 * Produce the complete, plain-English 3-question hardware assessment from a lightweight Hugging Face inspection.
 */
export function buildUserModelAssessment(
  inspection: HfRepoInspection,
  hardware: HardwareProfile | null,
  benchmarks: readonly BenchmarkRecord[] = [],
  meta: BuildUserAssessmentMeta = {},
): UserModelAssessment {
  const opts = meta.requestedOptions ?? {};
  const raw = analyzeHuggingFaceRepo(inspection, hardware, benchmarks, opts);
  const requestedCtx = opts.requestedContextTokens ?? (raw.role === 'embedding' || raw.role === 'reranker' ? 8192 : 131072);
  const kvCacheType = (opts.kvCacheType ?? 'f16').toLowerCase();
  const uBatchSize = Math.max(64, Math.min(8192, Math.round(opts.uBatchSize ?? 512)));
  // the same flash-attention decision every estimator surface makes (planFlashAttention, the estimator's branch): from the
  // build's cached --help when given; 'auto' (left to the build) when nothing plans one
  const flashAttention = opts.flashAttention ?? planFlashAttention({ capabilities: opts.capabilities ?? null }).value ?? 'auto';
  const configOptions = buildConfigurationOptions(inspection, hardware, benchmarks, raw, opts);
  const isUnfamiliarArch = !!raw.architecture && !raw.archRecognized;

  // ---- 1. Derive orthogonal failureCategory and 6-state UserVerdict ("Can I run it?") ----
  let verdict: UserVerdict;
  let failureCategory: FailureCategory = 'none';
  let headline: string;
  let explanation: string;

  if (raw.runtimeSupport.status === 'non-standalone') {
    verdict = 'unsupported-runtime';
    failureCategory = 'non-standalone';
    headline = raw.role === 'lora-adapter' ? 'Not a standalone model (LoRA/PEFT adapter)' : 'Not a standalone runnable model';
    explanation = raw.runtimeSupport.summary;
  } else if (raw.hardwareFit.status === 'gated-uninspectable') {
    verdict = 'unknown-missing-evidence';
    failureCategory = 'gated-access';
    headline = 'Gated repository — access required to inspect';
    explanation = 'This repository is gated on Hugging Face and hides file sizes or config files until you accept its license and authenticate.';
  } else if (raw.runtimeSupport.status === 'unsupported-os' || raw.runtimeSupport.status === 'unsupported-arch') {
    verdict = 'unsupported-runtime';
    failureCategory = 'unsupported-runtime';
    headline = raw.runtimeSupport.status === 'unsupported-os' ? 'Unsupported on this operating system' : 'Unsupported by the selected runtime';
    explanation = raw.runtimeSupport.summary;
  } else if (raw.evidenceLevel === 5 || raw.hardwareFit.status === 'unknown' || raw.runtimeSupport.status === 'unknown') {
    verdict = 'unknown-missing-evidence';
    failureCategory = raw.gated
      ? 'gated-access'
      : isUnfamiliarArch && raw.missingInformation.length === 0
        ? 'unknown-architecture'
        : 'missing-metadata';
    headline = raw.gated
      ? 'Gated repository — config/layer metadata requires Hugging Face access'
      : isUnfamiliarArch
        ? `Unfamiliar architecture (${raw.architecture}) with incomplete metadata`
        : 'Not enough metadata to verify hardware fit';
    explanation = raw.missingInformation.length
      ? raw.missingInformation.join(' ')
      : raw.evidenceSummary;
  } else if (raw.summaryStatus === 'verified-working' && raw.evidenceLevel === 1) {
    // M2: 'verified-working' is reserved strictly for measurements made on THIS PC (measuredOnThisPc === true).
    verdict = 'verified-working';
    failureCategory = 'none';
    headline = `Verified working locally on this PC (${raw.targetGpu?.name ?? 'this PC'})`;
    explanation = raw.evidenceSummary;
  } else if (raw.summaryStatus === 'benchmark-available' || raw.summaryStatus === 'verified-working') {
    // M2: same-card measurements from another PC (shipped catalog or external benchmarks) get their own verdict & label.
    verdict = 'measured-same-card';
    failureCategory = 'none';
    headline = `Measured on the same card elsewhere (${raw.targetGpu?.name ?? 'matching hardware'})`;
    explanation = raw.evidenceSummary;
  } else if (raw.hardwareFit.status === 'exceeds-resources') {
    const hasViableOption = configOptions.some((o) => o.resultingFit === 'gpu-resident' || o.resultingFit === 'multi-gpu-split');
    verdict = hasViableOption ? 'compatible-with-changes' : 'insufficient-resources';
    failureCategory = 'insufficient-memory';
    headline = hasViableOption
      ? 'Exceeds memory as configured, but fits with adjustments'
      : 'Insufficient GPU/system memory for this configuration';
    explanation = raw.hardwareFit.summary;
  } else if (raw.hardwareFit.status === 'cpu-offload' || raw.hardwareFit.status === 'multi-gpu-split' || raw.runtimeSupport.status === 'conditional-setup') {
    verdict = 'compatible-with-changes';
    if (isUnfamiliarArch) failureCategory = 'unknown-architecture';
    else if (raw.hardwareFit.status === 'cpu-offload') failureCategory = 'insufficient-memory';
    else failureCategory = 'none';
    headline = isUnfamiliarArch
      ? `Unfamiliar architecture (${raw.architecture}) — memory estimated, runtime unverified`
      : raw.hardwareFit.status === 'multi-gpu-split'
        ? 'Compatible across multiple GPUs'
        : raw.hardwareFit.status === 'cpu-offload'
          ? 'Compatible with CPU offloading'
          : 'Compatible with setup or configuration changes';
    explanation = raw.runtimeSupport.status === 'conditional-setup'
      ? `${raw.runtimeSupport.summary} ${raw.hardwareFit.summary}`
      : raw.hardwareFit.summary;
  } else {
    verdict = 'likely-compatible';
    failureCategory = isUnfamiliarArch ? 'unknown-architecture' : 'none';
    headline = `Likely compatible on ${raw.targetGpu?.name ?? 'this PC'} (not yet benchmarked here)`;
    explanation = `${raw.hardwareFit.summary} ${raw.runtimeSupport.summary}`;
  }

  // ---- 2. Performance evidence ("How well will it run?" — NEVER fabricated; exact matchedRecordId only, H1) ----
  const { exact, comparable } = pickExactAndComparableBenchmarks(raw, benchmarks);
  let howWellTier: UserModelAssessment['howWell']['tier'] = 'unknown';
  let exactMeasured: ExactPerformanceEvidence | null = null;
  let comparableEvidence: ComparablePerformanceEvidence | null = null;
  let howWellHeadline = 'Throughput is unknown (no matching benchmark recorded yet).';

  if (exact && (raw.evidenceLevel === 1 || raw.evidenceLevel === 2)) {
    const hm = headlineMetrics(exact);
    howWellTier = raw.evidenceLevel === 1 ? 'verified-exact' : 'published-exact';
    exactMeasured = {
      recordId: exact.id,
      decodeTokPerSec: hm.decodeTokPerSec,
      prefillTokPerSec: hm.prefillTokPerSec,
      ttftSeconds: hm.ttftSeconds,
      peakVramGiB: typeof exact.metrics.peakVramGiB === 'number' ? exact.metrics.peakVramGiB : null,
      servedContextTokens: exact.context.servedTokens ?? exact.context.configuredTokens,
      runtimeSummary: `${exact.runtime.engine} / ${exact.runtime.backend} (${exact.runtime.execution})`,
      sourceName: exact.provenance.sourceName,
      ...(exact.provenance.sourceUrl ? { sourceUrl: exact.provenance.sourceUrl } : {}),
      recordedAt: exact.provenance.recordedAt,
      evidenceTier: exact.provenance.evidenceTier === 'first-party-local' && exact.provenance.measuredOnThisPc === true
        ? 'first-party-local'
        : exact.provenance.origin === 'shipped-catalog'
          ? 'shipped-catalog'
          : exact.provenance.evidenceTier === 'community-verified'
            ? 'community-verified'
            : 'published-benchmark',
    };
    howWellHeadline = hm.decodeTokPerSec !== null
      ? `Measured ${hm.decodeTokPerSec} tok/s decode${hm.prefillTokPerSec !== null ? ` / ${hm.prefillTokPerSec} tok/s prefill` : ''} (${exact.provenance.sourceName}).`
      : raw.evidenceLevel === 1
        ? `Verified working locally (${exact.provenance.sourceName}); throughput rate was not reported.`
        : `Measured working on the same card elsewhere (${exact.provenance.sourceName}); throughput rate was not reported.`;
  } else if (comparable) {
    // also when the fit could not be judged (level 5): the run is still a run, said to be on its own card
    const hm = headlineMetrics(comparable);
    const targetCard = hardware?.gpus.find((g) => g.id === raw.targetGpu?.id);
    const ranQuant = comparable.quantization, wantQuant = raw.recommendedQuantization;
    const otherBuild = ranQuant && wantQuant && !quantVariantMatches(ranQuant, wantQuant) ? ranQuant : null;
    howWellTier = 'comparable-hardware';
    const differingAxes: string[] = [];
    if (otherBuild) differingAxes.push(`quantization (${otherBuild} vs ${wantQuant})`);
    if (raw.targetGpu && comparable.hardware.gpu.name.toLowerCase() !== raw.targetGpu.name.toLowerCase()) {
      differingAxes.push(`GPU (${comparable.hardware.gpu.name} vs ${raw.targetGpu.name})`);
    }
    if (raw.runtimeSupport.recommendedBackend && comparable.runtime.backend !== raw.runtimeSupport.recommendedBackend) {
      differingAxes.push(`backend (${comparable.runtime.backend} vs ${raw.runtimeSupport.recommendedBackend})`);
    }
    if ((comparable.context.servedTokens ?? comparable.context.configuredTokens) < requestedCtx) {
      differingAxes.push(`context (${(comparable.context.servedTokens ?? comparable.context.configuredTokens).toLocaleString('en-US')} vs ${requestedCtx.toLocaleString('en-US')})`);
    }
    if (opts.requestedExecution && comparable.runtime.execution !== opts.requestedExecution) {
      differingAxes.push(`execution (${comparable.runtime.execution} vs ${opts.requestedExecution})`);
    }
    comparableEvidence = {
      gpuName: comparable.hardware.gpu.name,
      sameCard: !!targetCard && gpuMatchesCard(comparable.hardware.gpu, targetCard),
      otherBuild,
      vramGiB: comparable.hardware.gpu.vramGiB,
      decodeTokPerSec: hm.decodeTokPerSec,
      prefillTokPerSec: hm.prefillTokPerSec,
      runtimeSummary: `${comparable.runtime.engine} / ${comparable.runtime.backend} (${comparable.runtime.execution})`,
      differingAxes,
      sourceName: comparable.provenance.sourceName,
      ...(comparable.provenance.sourceUrl ? { sourceUrl: comparable.provenance.sourceUrl } : {}),
      recordedAt: comparable.provenance.recordedAt,
    };
    howWellHeadline = `No exact measurement on this setup; comparable result on ${comparable.hardware.gpu.name} measured ${hm.decodeTokPerSec ?? '?'} tok/s decode (your speed will differ).`;
  }

  const execMap: Record<ModelPageAssessment['executionMode'], IntelExecution | null> = {
    'native-gpu': 'native',
    'native-gpu-offload': 'native',
    'native-cpu': 'native',
    'wsl2-container-gpu': 'docker-wsl',
    'external-app-workflow': 'native',
    'not-runnable-standalone': null,
  };

  const requestedCtxAssess = raw.contextAssessments.find((c) => c.contextTokens === requestedCtx);
  const analyticalMaxGiB = requestedCtxAssess?.estimatedVramGiB ?? raw.hardwareFit.estimatedVramGiBMax;
  const analyticalMinGiB = requestedCtxAssess?.estimatedVramGiB ?? raw.hardwareFit.estimatedVramGiBMin;
  // H1 + N5: basis is 'measured' ONLY when the totals shown are the exact matched record's measured peak VRAM;
  // if measured at a longer window or whole-card scope, say so explicitly in memoryLines.
  const measuredPeak = exactMeasured?.peakVramGiB ?? null;
  const memBasis: 'measured' | 'estimated' | 'unknown' = measuredPeak !== null
    ? 'measured'
    : analyticalMinGiB !== null
      ? 'estimated'
      : 'unknown';
  const displayMinGiB = measuredPeak !== null ? measuredPeak : analyticalMinGiB;
  const displayMaxGiB = measuredPeak !== null ? measuredPeak : analyticalMaxGiB;
  const extraMemLines: string[] = [];
  if (measuredPeak !== null && exactMeasured && exact) {
    if (exactMeasured.servedContextTokens > requestedCtx) {
      extraMemLines.push(`Measured peak VRAM (${measuredPeak} GiB) was recorded at ${exactMeasured.servedContextTokens.toLocaleString('en-US')} tokens (longer than the requested ${requestedCtx.toLocaleString('en-US')}-token window).`);
    }
    if (exact.metrics.vramScope === 'whole-card') {
      extraMemLines.push(`Measured peak VRAM (${measuredPeak} GiB) is whole-card usage including desktop/display load.`);
    }
  } else if (memBasis === 'estimated' && !raw.hardwareFit.memoryLines.some((l) => /estimate only \(not measured\)/i.test(l))) {
    extraMemLines.push('Estimate only (not measured): weights + KV cache + 1.0 GiB margin. Does not account for unmeasured Windows display headroom, long-context compute scratch, hybrid/recurrent state buffers, or backend allocation variance.');
  }

  return {
    canRun: {
      verdict,
      label: USER_VERDICT_LABEL[verdict],
      headline,
      explanation,
      failureCategory,
      isUnfamiliarArchitecture: isUnfamiliarArch,
    },
    howToRun: {
      recommendedEngine: raw.runtimeSupport.recommendedEngine,
      recommendedBackend: raw.runtimeSupport.recommendedBackend,
      recommendedExecution: opts.requestedExecution ?? execMap[raw.executionMode],
      recommendedQuantization: raw.recommendedQuantization,
      availableQuantizations: raw.availableQuantizations,
      requestedContextTokens: requestedCtx,
      supportedContextTokens: highestFittingContext(raw),
      kvCacheType,
      uBatchSize,
      flashAttention,
      expectedMemory: {
        weightsGiB: raw.hardwareFit.weightsGiB,
        totalMinGiB: displayMinGiB,
        totalMaxGiB: displayMaxGiB,
        measuredPeakVramGiB: measuredPeak,
        availableVramGiB: raw.targetGpu?.freeVramGiB ?? raw.targetGpu?.vramGiB ?? null,
        unifiedMemory: raw.targetGpu?.unifiedMemory === true,
        basis: memBasis,
        lines: [...raw.hardwareFit.memoryLines, ...extraMemLines],
      },
      dependencies: raw.runtimeSupport.dependencies,
      constraintsAndRisks: [...raw.caveats, ...raw.metadataConflicts],
      configurationOptions: configOptions,
    },
    howWell: {
      tier: howWellTier,
      headline: howWellHeadline,
      exactMeasured,
      comparableEvidence,
      discrepancyNote: raw.evidenceDiscrepancy ?? null,
    },
    provenance: {
      repo: raw.repo,
      sha: raw.sha,
      ...(meta.revision ? { revision: meta.revision } : {}),
      cacheStatus: meta.cacheStatus ?? 'live',
      ...(meta.cachedAt ? { cachedAt: meta.cachedAt } : {}),
      ...(meta.offlineNotice ? { offlineNotice: meta.offlineNotice } : {}),
      archFamily: raw.archFamily,
      architecture: raw.architecture,
      archKnowledgeTier: raw.archKnowledgeTier ?? (raw.archRecognized ? 'analytical-supported' : 'unknown-experimental'),
      evidenceLevel: raw.evidenceLevel,
      evidenceLevelLabel: EVIDENCE_LEVEL_LABEL[raw.evidenceLevel],
      metadataSources: meta.metadataSources ?? [],
      missingEvidence: raw.missingInformation,
      metadataConflicts: raw.metadataConflicts,
      rawAssessment: raw,
    },
  };
}

/**
 * Structured degraded assessment when a repository cannot be fetched or validated (404, 401/403 gated,
 * invalid/dataset/space URL, or offline without a cached snapshot). Never throws unhandled UI errors.
 */
export function buildUnavailableAssessment(input: {
  repo: string;
  failureCategory: 'gated-access' | 'unavailable-or-offline' | 'non-standalone';
  headline: string;
  explanation: string;
  missingEvidence?: string[];
  dependencies?: RepoDependency[];
  offlineNotice?: string;
  revision?: string;
}): UserModelAssessment {
  const verdict: UserVerdict = input.failureCategory === 'non-standalone'
    ? 'unsupported-runtime'
    : 'unknown-missing-evidence';
  return {
    canRun: {
      verdict,
      label: USER_VERDICT_LABEL[verdict],
      headline: input.headline,
      explanation: input.explanation,
      failureCategory: input.failureCategory,
      isUnfamiliarArchitecture: false,
    },
    howToRun: {
      recommendedEngine: null,
      recommendedBackend: null,
      recommendedExecution: null,
      recommendedQuantization: null,
      availableQuantizations: [],
      requestedContextTokens: 0,
      supportedContextTokens: null,
      kvCacheType: 'f16',
      uBatchSize: 512,
      flashAttention: 'auto',
      expectedMemory: {
        weightsGiB: null,
        totalMinGiB: null,
        totalMaxGiB: null,
        measuredPeakVramGiB: null,
        availableVramGiB: null,
        unifiedMemory: false,
        basis: 'unknown',
        lines: [],
      },
      dependencies: input.dependencies ?? [],
      constraintsAndRisks: [],
      configurationOptions: [],
    },
    howWell: {
      tier: 'unknown',
      headline: 'Throughput is unknown because repository metadata could not be inspected.',
      exactMeasured: null,
      comparableEvidence: null,
      discrepancyNote: null,
    },
    provenance: {
      repo: input.repo,
      sha: null,
      ...(input.revision ? { revision: input.revision } : {}),
      cacheStatus: 'unavailable',
      ...(input.offlineNotice ? { offlineNotice: input.offlineNotice } : {}),
      archFamily: null,
      architecture: null,
      archKnowledgeTier: input.failureCategory === 'non-standalone' ? 'non-standalone' : 'unknown-experimental',
      evidenceLevel: 5,
      evidenceLevelLabel: EVIDENCE_LEVEL_LABEL[5],
      metadataSources: [],
      missingEvidence: input.missingEvidence ?? [input.explanation],
      metadataConflicts: [],
      rawAssessment: null,
    },
  };
}
