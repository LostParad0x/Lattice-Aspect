import { DEFAULT_MARGIN_BYTES, DEFAULT_SLOTS, DISPLAY_CARD_CAUTION, KV_BYTES, QUANT_BITS, WINDOWS_DISPLAY_RESERVE_CAVEAT, assumedDesktopFor, displayReserveFor, estimateFit, fitCards, gib, windowScratchBytesFor, type FitArch, type FitCard, type GpuFact, type HardwareProfile, type SlidingWindowSpec } from './local-hardware.js';
import { isRepoName, measuredRuns, reportedRuns, runWindow, type CatalogEngine, type CatalogModel, type CatalogView, type EngineRoute, type FlashAttention, type MeasuredRun, type ReportedRun } from './local-catalog.js';
import { calibrationVerdictFor, isRecurrentArch, planFlashAttention, type CalibrationLoadMode } from './local-calibration-runs.js';
import { SYSTEM_RESERVE_BYTES } from './local-models.js';

/**
 * Model Intelligence & Hardware Compatibility engine (Phase 3 foundation, 2026-11-23;
 * docs/research/model-intelligence-architecture.md).
 *
 * Pure, strictly validated, zero external dependencies, zero network calls. Extends and composes Lattice Aspect's existing
 * Local AI Cockpit primitives (HardwareProfile, CatalogView, estimateFit) rather than duplicating them.
 *
 * Epistemic invariants enforced here:
 *  1. An analytical estimate never promotes to verified-working, benchmark-available, or reported-working.
 *  2. A short-context measurement (e.g. 8K or 32K) is never promoted to a verified or benchmarked long-context (131K/262K).
 *  3. A benchmark from another GPU is never presented as a measurement of the user's GPU; it travels separately.
 *  4. Conflicting measurements are preserved with an explanation of differing axes rather than silently averaged.
 *  5. Runtime startup/prerequisite failures (such as missing hipblas.dll) are distinguished from hardware incompatibility.
 *  6. Heterogeneous multi-GPU VRAM is never silently pooled across cards unless explicitly requested.
 */

export const INTELLIGENCE_VERSION = 1;

export type IntelModelKind = 'text' | 'multimodal' | 'embedding' | 'reranker' | 'audio' | 'image' | 'video';
export type AttentionType = 'mha' | 'gqa' | 'mla' | 'hybrid-linear' | 'sliding-window' | 'unknown';
export type IntelModality = 'text' | 'vision' | 'audio' | 'image-gen' | 'video-gen' | 'embedding' | 'rerank';
export type IntelCapability = 'general' | 'coding' | 'reasoning' | 'tool-use' | 'vision' | 'speculative-mtp';
export type IntelRuntimeEngine = 'llama-cpp' | 'vllm' | 'strata' | 'ollama' | 'lm-studio' | 'comfyui' | 'other';
export type IntelBackend = 'vulkan' | 'cuda' | 'rocm' | 'hip' | 'sycl' | 'metal' | 'cpu' | 'wsl-rocm-docker' | 'wsl-cuda-docker' | 'own';
export type IntelExecution = 'native' | 'wsl2' | 'docker-wsl' | 'docker-linux';
export type IntelGpuVendor = 'amd' | 'nvidia' | 'intel' | 'apple' | 'other';
export type IntelOsFamily = 'windows' | 'linux' | 'macos' | 'unknown';

export interface IntelModelFile {
  path: string;
  role: string;
  bytes: number;
  sha256?: string;
}

export interface IntelArchFacts {
  layers: number;
  kvHeads: number;
  keyLength: number;
  valueLength: number;
  sliding?: SlidingWindowSpec;
}

export type IntelModelSource =
  | { kind: 'huggingface'; repo: string; revision?: string }
  | { kind: 'local'; from?: string };

export interface IntelModel {
  id: string;
  name: string;
  family?: string;
  developer?: string;
  kind: IntelModelKind;
  source: IntelModelSource;
  totalParameters?: number;
  activeParameters?: number;
  isMoe?: boolean;
  architecture?: string;
  attentionType?: AttentionType;
  fullAttentionInterval?: number;
  slidingWindowTokens?: number;
  arch?: IntelArchFacts;
  modalities?: IntelModality[];
  capabilities?: IntelCapability[];
  nativeContextTokens?: number;
  extendedContextTokens?: number;
  quantization?: string;
  downloadBytes?: number;
  fileSet: IntelModelFile[];
  supportedRuntimes?: IntelRuntimeEngine[];
  licence?: string;
  gated?: boolean;
  lastVerifiedAt?: string;
  notes?: string[];
}

export interface IntelGpuSnapshot {
  name: string;
  vendor: IntelGpuVendor;
  deviceId?: string;
  architecture?: string;
  vramGiB: number;
  memoryBandwidthGBs?: number;
  count?: number;
  multiGpuMode?: 'none' | 'layer-split' | 'tensor-parallel' | 'pipeline-parallel' | 'heterogeneous';
}

export interface HardwareSnapshot {
  gpu: IntelGpuSnapshot;
  cpu?: { name?: string; cores?: number; threads?: number };
  systemRamGiB?: number;
  os: { family: IntelOsFamily; version?: string };
  driverVersion?: string;
  desktopVramInUseGiB?: number;
}

export interface IntelRuntimeConfig {
  engine: IntelRuntimeEngine;
  version: string;
  backend: IntelBackend;
  execution: IntelExecution;
  gpuLayers?: number;
  kvCacheType?: string;
  flashAttention?: 'on' | 'off' | 'auto';
  batchSize?: number;
  ubatchSize?: number;
  concurrentRequests?: number;
  speculative?: { method: string; draftModel?: string; acceptanceRate?: number };
  extraFlags?: string[];
}

export type BenchmarkOutcomeStatus = 'success' | 'spilled' | 'runtime-failure' | 'oom' | 'incompatible';
export type FailureKind = 'none' | 'vram-oom' | 'ram-oom' | 'context-limit' | 'unsupported-arch' | 'missing-prerequisite' | 'driver-crash' | 'config-error' | 'timeout' | 'unknown';

export interface BenchmarkMeasurement {
  promptTokens: number;
  outputTokens?: number;
  prefillTokPerSec?: number;
  decodeTokPerSec?: number;
  ttftSeconds?: number;
}

export type EvidenceTier = 'first-party-local' | 'published-benchmark' | 'community-verified' | 'community-unverified' | 'analytical-estimate';
export type ConfidenceLevel = 'high' | 'medium' | 'low';

export interface BenchmarkRecord {
  id: string;
  modelId: string;
  repo?: string;
  revision?: string;
  quantization?: string;
  fileName?: string;
  hardware: HardwareSnapshot;
  runtime: IntelRuntimeConfig;
  context: { configuredTokens: number; servedTokens?: number; nativeMaxTokens?: number };
  outcome: { status: BenchmarkOutcomeStatus; failureKind: FailureKind; summary: string; toolCallVerified?: boolean; visionVerified?: boolean };
  workload: { method: string; repetitions?: number; outputTokens?: number; warmupExcluded?: boolean; description?: string };
  metrics: { loadSeconds?: number; peakVramGiB?: number; vramScope?: 'model-only' | 'whole-card'; peakSystemRamGiB?: number; measurements: BenchmarkMeasurement[] };
  provenance: { evidenceTier: EvidenceTier; confidence: ConfidenceLevel; sourceName: string; sourceUrl?: string; sourceReport?: string; recordedAt: string; reproducible: boolean; measuredOnThisPc?: boolean; origin?: 'shipped-catalog' | 'user-catalog'; notes?: string[] };
}

export interface IntelligenceFile {
  version: number;
  generatedAt?: string;
  description?: string;
  models: IntelModel[];
  benchmarks: BenchmarkRecord[];
}

/** The 7 required compatibility classifications from the Lattice Aspect Model Intelligence specification. */
export type CompatibilityStatus =
  | 'verified-working'
  | 'benchmark-available'
  | 'reported-working'
  | 'estimated-compatible'
  | 'cpu-offload-required'
  | 'incompatible'
  | 'unknown';

export const COMPATIBILITY_LABEL: Readonly<Record<CompatibilityStatus, string>> = Object.freeze({
  'verified-working': 'Verified working',
  'benchmark-available': 'Benchmark available',
  'reported-working': 'Reported working',
  'estimated-compatible': 'Estimated compatible',
  'cpu-offload-required': 'CPU offload required',
  incompatible: 'Incompatible',
  unknown: 'Unknown',
});

export const EVIDENCE_LABEL: Readonly<Record<EvidenceTier, string>> = Object.freeze({
  'first-party-local': 'Local test',
  'published-benchmark': 'Published benchmark',
  'community-verified': 'Community verified',
  'community-unverified': 'Community report',
  'analytical-estimate': 'Memory analysis',
});

export const EVIDENCE_RANK: Readonly<Record<EvidenceTier, number>> = Object.freeze({
  'first-party-local': 0,
  'published-benchmark': 1,
  'community-verified': 2,
  'community-unverified': 3,
  'analytical-estimate': 4,
});

export const COMPATIBILITY_RANK: Readonly<Record<CompatibilityStatus, number>> = Object.freeze({
  'verified-working': 0,
  'benchmark-available': 1,
  'reported-working': 2,
  'estimated-compatible': 3,
  'cpu-offload-required': 4,
  unknown: 5,
  incompatible: 6,
});

export interface BenchmarkConflict {
  kind: 'throughput-divergence' | 'outcome-disagreement';
  summary: string;
  differingAxes: string[];
  recordIds: string[];
}

export interface CompatibilityAlternative {
  label: string;
  reason: string;
  modelId?: string;
  suggestedContextTokens?: number;
  suggestedKvCacheType?: string;
  suggestedBackend?: IntelBackend;
}

export interface MemoryBreakdown {
  weightsBytes: number | null;
  kvCacheBytes: number | null;
  projectorBytes: number;
  marginBytes: number;
  totalRequiredBytes: number | null;
  basis: 'measured' | 'estimated' | 'unknown';
  lines: string[];
}

export interface CompatibilityRequest {
  model: IntelModel;
  contextTokens: number;
  gpuId?: string;
  backend?: IntelBackend;
  engine?: IntelRuntimeEngine;
  kvCacheType?: string;
  flashAttention?: FlashAttention;
  slots?: number;
  ubatch?: number;
  loadMode?: CalibrationLoadMode;
  build?: string;
  includeProjector?: boolean;
  allowMultiGpuSplit?: boolean;
}

export interface CompatibilityEvaluation {
  modelId: string;
  modelName: string;
  quantization?: string;
  gpuName: string | null;
  gpuDeviceId: string | null;
  requestedContextTokens: number;
  verifiedContextTokens: number | null;
  backend: IntelBackend | null;
  status: CompatibilityStatus;
  evidenceTier: EvidenceTier | 'none';
  confidence: ConfidenceLevel | 'none';
  headline: string;
  /** "Tight, may spill" (TIGHT_LABEL, local-hardware.ts): estimated compatible on the reserve case with under 0.5 GiB to spare. */
  tight?: true;
  startupIssue?: { failureKind: FailureKind; summary: string; recordId: string };
  performance: {
    decodeTokPerSec: number | null;
    prefillTokPerSec: number | null;
    ttftSeconds: number | null;
    promptTokens: number | null;
    tokPerSecPerGiB: number | null;
    fromRecordId: string | null;
    contextMismatchNote?: string;
  };
  memory: MemoryBreakdown;
  matchingRecords: BenchmarkRecord[];
  otherHardwareRecords: BenchmarkRecord[];
  conflicts: BenchmarkConflict[];
  alternatives: CompatibilityAlternative[];
  cannotKnow: string[];
}

export type CompatibilityTableView = 'my-hardware' | 'all-hardware' | 'my-benchmarks' | 'community';
export type CompatibilitySortKey = 'compatibility' | 'decode' | 'prefill' | 'efficiency' | 'context' | 'vram' | 'evidence' | 'name';

export interface CompatibilityFilter {
  view: CompatibilityTableView;
  gpuId?: string;
  gpuQuery?: string;
  family?: string;
  backend?: IntelBackend;
  quantization?: string;
  capability?: IntelCapability;
  minContextTokens?: number;
  maxVramGiB?: number;
  statuses?: CompatibilityStatus[];
  evidenceTiers?: EvidenceTier[];
  gpuResidentOnly?: boolean;
  flashAttention?: FlashAttention;
  capabilities?: { flashAttention: boolean } | null;
  slots?: number;
  sortBy?: CompatibilitySortKey;
  sortDir?: 'asc' | 'desc';
}

export interface CompatibilityRow {
  rowId: string;
  modelId: string;
  modelName: string;
  family: string | null;
  quantization: string | null;
  isMoe: boolean;
  capabilities: IntelCapability[];
  gpuName: string;
  gpuVendor: IntelGpuVendor;
  gpuDeviceId: string | null;
  gpuVramGiB: number | null;
  backend: IntelBackend | null;
  engine: IntelRuntimeEngine | null;
  contextTokens: number;
  status: CompatibilityStatus;
  evidenceTier: EvidenceTier | 'none';
  decodeTokPerSec: number | null;
  prefillTokPerSec: number | null;
  vramGiB: number | null;
  vramIsMeasured: boolean;
  tokPerSecPerGiB: number | null;
  sourceName: string;
  sourceUrl?: string;
  recordedAt?: string;
  hasConflicts: boolean;
  conflictCount: number;
  evaluation?: CompatibilityEvaluation;
  record?: BenchmarkRecord;
}

export interface CommunitySubmission {
  schemaVersion: 1;
  submittedAt: string;
  model: {
    repo: string;
    revision: string;
    fileName?: string;
    quantization?: string;
    sha256?: string;
  };
  hardware: {
    gpuName: string;
    gpuVendor: IntelGpuVendor;
    gpuDeviceId?: string;
    gpuVramGiB: number;
    gpuCount: number;
    systemRamGiB?: number;
    osFamily: IntelOsFamily;
  };
  runtime: {
    engine: IntelRuntimeEngine;
    version: string;
    backend: IntelBackend;
    execution: IntelExecution;
    gpuLayers?: number;
    kvCacheType?: string;
    flashAttention?: 'on' | 'off' | 'auto';
    concurrentRequests?: number;
    speculativeMethod?: string;
  };
  context: { configuredTokens: number; servedTokens?: number };
  outcome: { status: BenchmarkOutcomeStatus; failureKind: FailureKind; toolCallVerified?: boolean; visionVerified?: boolean };
  workload: { method: string; repetitions?: number; outputTokens?: number; warmupExcluded?: boolean };
  metrics: { loadSeconds?: number; peakVramGiB?: number; vramScope?: 'model-only' | 'whole-card'; peakSystemRamGiB?: number; measurements: BenchmarkMeasurement[] };
  privacyStripped: string[];
}

// ---------------------------------------------------------------------------------------------------- limits & validation

export const INTEL_LIMITS = Object.freeze({
  modelsPerFile: 1000,
  benchmarksPerFile: 2000,
  filesPerModel: 64,
  measurementsPerRecord: 40,
  notes: 16,
  noteChars: 400,
  nameChars: 160,
  flags: 40,
});

const MODEL_KINDS: Record<IntelModelKind, true> = { text: true, multimodal: true, embedding: true, reranker: true, audio: true, image: true, video: true };
const ATTENTION_TYPES: Record<AttentionType, true> = { mha: true, gqa: true, mla: true, 'hybrid-linear': true, 'sliding-window': true, unknown: true };
const MODALITIES: Record<IntelModality, true> = { text: true, vision: true, audio: true, 'image-gen': true, 'video-gen': true, embedding: true, rerank: true };
const CAPABILITIES: Record<IntelCapability, true> = { general: true, coding: true, reasoning: true, 'tool-use': true, vision: true, 'speculative-mtp': true };
const ENGINES: Record<IntelRuntimeEngine, true> = { 'llama-cpp': true, vllm: true, strata: true, ollama: true, 'lm-studio': true, comfyui: true, other: true };
const BACKENDS: Record<IntelBackend, true> = { vulkan: true, cuda: true, rocm: true, hip: true, sycl: true, metal: true, cpu: true, 'wsl-rocm-docker': true, 'wsl-cuda-docker': true, own: true };
const EXECUTIONS: Record<IntelExecution, true> = { native: true, wsl2: true, 'docker-wsl': true, 'docker-linux': true };
const VENDORS: Record<IntelGpuVendor, true> = { amd: true, nvidia: true, intel: true, apple: true, other: true };
const OS_FAMILIES: Record<IntelOsFamily, true> = { windows: true, linux: true, macos: true, unknown: true };
const OUTCOMES: Record<BenchmarkOutcomeStatus, true> = { success: true, spilled: true, 'runtime-failure': true, oom: true, incompatible: true };
const FAILURE_KINDS: Record<FailureKind, true> = { none: true, 'vram-oom': true, 'ram-oom': true, 'context-limit': true, 'unsupported-arch': true, 'missing-prerequisite': true, 'driver-crash': true, 'config-error': true, timeout: true, unknown: true };
const EVIDENCE_TIERS: Record<EvidenceTier, true> = { 'first-party-local': true, 'published-benchmark': true, 'community-verified': true, 'community-unverified': true, 'analytical-estimate': true };
const CONFIDENCE: Record<ConfidenceLevel, true> = { high: true, medium: true, low: true };
const FLASH: Record<'on' | 'off' | 'auto', true> = { on: true, off: true, auto: true };
const MULTI_GPU: Record<'none' | 'layer-split' | 'tensor-parallel' | 'pipeline-parallel' | 'heterogeneous', true> = { none: true, 'layer-split': true, 'tensor-parallel': true, 'pipeline-parallel': true, heterogeneous: true };
const VRAM_SCOPE: Record<'model-only' | 'whole-card', true> = { 'model-only': true, 'whole-card': true };

const ID = /^[a-z0-9][a-z0-9._-]{0,95}$/;
const HEX4 = /^[0-9a-f]{4}$/;
const HEX40 = /^[0-9a-f]{40}$/i;
const HEX64 = /^[0-9a-f]{64}$/i;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})?)?$/;
const GIB = 1024 ** 3;

class Bad extends Error {}
const bad = (msg: string): never => { throw new Bad(msg); };
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const obj = (v: unknown, f: string): Obj => (isObj(v) ? v : bad(`${f} must be an object`));
const hasControl = (s: string) => { for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (c < 32 || c === 127) return true; } return false; };

function text(v: unknown, f: string, max: number): string {
  if (typeof v !== 'string' || !v.trim()) return bad(`${f} must be non-empty text`);
  if (v.length > max) return bad(`${f} exceeds ${max} characters`);
  if (hasControl(v)) return bad(`${f} contains a control character`);
  return v.trim();
}
const optText = (v: unknown, f: string, max: number) => (v === undefined ? undefined : text(v, f, max));
const id = (v: unknown, f: string) => (typeof v === 'string' && ID.test(v) && !/\.\.|\.$/.test(v) ? v : bad(`${f} must be lower-case letters, digits, dots, dashes or underscores`));
function int(v: unknown, f: string, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) return bad(`${f} must be a whole number from ${min} to ${max}`);
  return v;
}
const optInt = (v: unknown, f: string, min: number, max: number) => (v === undefined ? undefined : int(v, f, min, max));
function num(v: unknown, f: string, min: number, max: number, above = false): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || (above ? v <= min : v < min) || v > max) return bad(`${f} must be a finite number`);
  return v;
}
const optNum = (v: unknown, f: string, min: number, max: number, above = false) => (v === undefined ? undefined : num(v, f, min, max, above));
const optBool = (v: unknown, f: string) => (v === undefined ? undefined : typeof v === 'boolean' ? v : bad(`${f} must be true or false`));
function oneOf<T extends string>(v: unknown, f: string, allowed: Record<T, unknown>): T {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(allowed, v) ? v as T : bad(`${f} must be one of: ${Object.keys(allowed).join(', ')}`);
}
function isoDate(v: unknown, f: string): string {
  const s = text(v, f, 40);
  if (!ISO_DATE.test(s) || Number.isNaN(Date.parse(s))) return bad(`${f} must be an ISO date`);
  return s;
}
function httpsUrl(v: unknown, f: string): string {
  const s = text(v, f, 500);
  let u: URL;
  try { u = new URL(s); } catch { return bad(`${f} is not a valid URL`); }
  if (u.protocol !== 'https:') return bad(`${f} must use https://`);
  if (u.username || u.password) return bad(`${f} must not include credentials`);
  return s;
}
function optNotes(v: unknown, f = 'notes'): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > INTEL_LIMITS.notes) return bad(`${f} must be a list of at most ${INTEL_LIMITS.notes} lines`);
  return v.map((n, i) => text(n, `${f}[${i}]`, INTEL_LIMITS.noteChars));
}
function optEnumList<T extends string>(v: unknown, f: string, allowed: Record<T, unknown>, max = 16): T[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > max) return bad(`${f} must be a list of at most ${max} items`);
  return [...new Set(v.map((x, i) => oneOf(x, `${f}[${i}]`, allowed)))];
}

function validateModel(raw: Obj): IntelModel {
  const srcObj = obj(raw.source, 'source');
  let source: IntelModelSource;
  if (srcObj.kind === 'huggingface') {
    const r = isRepoName(srcObj.repo) ? srcObj.repo : bad('source.repo must be "owner/name"');
    const rev = srcObj.revision === undefined ? undefined : typeof srcObj.revision === 'string' && HEX40.test(srcObj.revision) ? srcObj.revision.toLowerCase() : bad('source.revision must be a 40-hex commit');
    source = { kind: 'huggingface', repo: r, ...(rev ? { revision: rev } : {}) };
  } else if (srcObj.kind === 'local') {
    const from = optText(srcObj.from, 'source.from', 300);
    source = { kind: 'local', ...(from ? { from } : {}) };
  } else return bad('source.kind must be huggingface or local');

  const fileList = raw.fileSet === undefined ? [] : Array.isArray(raw.fileSet) && raw.fileSet.length <= INTEL_LIMITS.filesPerModel ? raw.fileSet : bad(`fileSet must be a list of at most ${INTEL_LIMITS.filesPerModel} files`);
  const fileSet: IntelModelFile[] = fileList.map((entry, i) => {
    const f = obj(entry, `fileSet[${i}]`);
    const p = text(f.path, `fileSet[${i}].path`, 400);
    if (p.includes('..') || p.includes('\\') || p.startsWith('/')) bad(`fileSet[${i}].path must be a relative forward-slash path`);
    const sha = f.sha256 === undefined ? undefined : typeof f.sha256 === 'string' && HEX64.test(f.sha256) ? f.sha256.toLowerCase() : bad(`fileSet[${i}].sha256 must be 64 hex characters`);
    return { path: p, role: text(f.role, `fileSet[${i}].role`, 40), bytes: int(f.bytes, `fileSet[${i}].bytes`, 1, Number.MAX_SAFE_INTEGER), ...(sha ? { sha256: sha } : {}) };
  });

  let arch: IntelArchFacts | undefined;
  if (raw.arch !== undefined) {
    const a = obj(raw.arch, 'arch');
    arch = { layers: int(a.layers, 'arch.layers', 1, 1024), kvHeads: num(a.kvHeads, 'arch.kvHeads', 0, 1024, true), keyLength: int(a.keyLength, 'arch.keyLength', 1, 4096), valueLength: int(a.valueLength, 'arch.valueLength', 1, 4096) };
  }

  const out: IntelModel = { id: id(raw.id, 'id'), name: text(raw.name, 'name', INTEL_LIMITS.nameChars), kind: oneOf(raw.kind, 'kind', MODEL_KINDS), source, fileSet };
  const family = optText(raw.family, 'family', 80), developer = optText(raw.developer, 'developer', 80), architecture = optText(raw.architecture, 'architecture', 60);
  const totalParameters = optNum(raw.totalParameters, 'totalParameters', 0, 1e15, true), activeParameters = optNum(raw.activeParameters, 'activeParameters', 0, 1e15, true);
  const isMoe = optBool(raw.isMoe, 'isMoe'), fullAttentionInterval = optInt(raw.fullAttentionInterval, 'fullAttentionInterval', 1, 128), slidingWindowTokens = optInt(raw.slidingWindowTokens, 'slidingWindowTokens', 64, 16_777_216);
  const attentionType = raw.attentionType === undefined ? undefined : oneOf(raw.attentionType, 'attentionType', ATTENTION_TYPES);
  const modalities = optEnumList(raw.modalities, 'modalities', MODALITIES);
  const capabilities = optEnumList(raw.capabilities, 'capabilities', CAPABILITIES);
  const nativeContextTokens = optInt(raw.nativeContextTokens, 'nativeContextTokens', 1, 16_777_216), extendedContextTokens = optInt(raw.extendedContextTokens, 'extendedContextTokens', 1, 67_108_864);
  const quantization = optText(raw.quantization, 'quantization', 40), downloadBytes = optInt(raw.downloadBytes, 'downloadBytes', 1, Number.MAX_SAFE_INTEGER);
  const supportedRuntimes = optEnumList(raw.supportedRuntimes, 'supportedRuntimes', ENGINES);
  const licence = optText(raw.licence, 'licence', 80), gated = optBool(raw.gated, 'gated');
  const lastVerifiedAt = raw.lastVerifiedAt === undefined ? undefined : isoDate(raw.lastVerifiedAt, 'lastVerifiedAt');
  const notes = optNotes(raw.notes);

  if (family) out.family = family;
  if (developer) out.developer = developer;
  if (totalParameters !== undefined) out.totalParameters = totalParameters;
  if (activeParameters !== undefined) out.activeParameters = activeParameters;
  if (isMoe !== undefined) out.isMoe = isMoe;
  if (architecture) out.architecture = architecture;
  if (attentionType) out.attentionType = attentionType;
  if (fullAttentionInterval !== undefined) out.fullAttentionInterval = fullAttentionInterval;
  if (slidingWindowTokens !== undefined) out.slidingWindowTokens = slidingWindowTokens;
  if (arch) out.arch = arch;
  if (modalities) out.modalities = modalities;
  if (capabilities) out.capabilities = capabilities;
  if (nativeContextTokens !== undefined) out.nativeContextTokens = nativeContextTokens;
  if (extendedContextTokens !== undefined) out.extendedContextTokens = extendedContextTokens;
  if (quantization) out.quantization = quantization;
  if (downloadBytes !== undefined) out.downloadBytes = downloadBytes;
  if (supportedRuntimes) out.supportedRuntimes = supportedRuntimes;
  if (licence) out.licence = licence;
  if (gated !== undefined) out.gated = gated;
  if (lastVerifiedAt) out.lastVerifiedAt = lastVerifiedAt;
  if (notes) out.notes = notes;
  return out;
}

function isTraceableBenchmarkUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    const segments = u.pathname.split('/').filter(Boolean);
    if (segments.length === 0) return false; // bare homepage (e.g. https://level1techs.com)
    if (/^(?:www\.)?github\.com$/i.test(u.hostname) && segments.length <= 2) return false; // bare repo root (e.g. https://github.com/ggml-org/llama.cpp)
    return true;
  } catch {
    return false;
  }
}

function validateBenchmark(raw: Obj): BenchmarkRecord {
  const hwObj = obj(raw.hardware, 'hardware'), gpuObj = obj(hwObj.gpu, 'hardware.gpu'), osObj = obj(hwObj.os, 'hardware.os');
  const devId = gpuObj.deviceId === undefined ? undefined : typeof gpuObj.deviceId === 'string' && HEX4.test(gpuObj.deviceId.toLowerCase()) ? gpuObj.deviceId.toLowerCase() : bad('hardware.gpu.deviceId must be 4 hex characters');
  const gpu: IntelGpuSnapshot = {
    name: text(gpuObj.name, 'hardware.gpu.name', 160),
    vendor: oneOf(gpuObj.vendor, 'hardware.gpu.vendor', VENDORS),
    vramGiB: num(gpuObj.vramGiB, 'hardware.gpu.vramGiB', 0, 4096, true),
    ...(devId ? { deviceId: devId } : {}),
    ...(gpuObj.architecture !== undefined ? { architecture: text(gpuObj.architecture, 'hardware.gpu.architecture', 80) } : {}),
    ...(gpuObj.memoryBandwidthGBs !== undefined ? { memoryBandwidthGBs: num(gpuObj.memoryBandwidthGBs, 'hardware.gpu.memoryBandwidthGBs', 0, 100_000, true) } : {}),
    ...(gpuObj.count !== undefined ? { count: int(gpuObj.count, 'hardware.gpu.count', 1, 64) } : {}),
    ...(gpuObj.multiGpuMode !== undefined ? { multiGpuMode: oneOf(gpuObj.multiGpuMode, 'hardware.gpu.multiGpuMode', MULTI_GPU) } : {}),
  };
  let cpu: HardwareSnapshot['cpu'];
  if (hwObj.cpu !== undefined) {
    const c = obj(hwObj.cpu, 'hardware.cpu');
    cpu = { ...(c.name !== undefined ? { name: text(c.name, 'hardware.cpu.name', 120) } : {}), ...(c.cores !== undefined ? { cores: int(c.cores, 'hardware.cpu.cores', 1, 1024) } : {}), ...(c.threads !== undefined ? { threads: int(c.threads, 'hardware.cpu.threads', 1, 2048) } : {}) };
  }
  const hardware: HardwareSnapshot = {
    gpu,
    ...(cpu ? { cpu } : {}),
    ...(hwObj.systemRamGiB !== undefined ? { systemRamGiB: num(hwObj.systemRamGiB, 'hardware.systemRamGiB', 0, 65536, true) } : {}),
    os: { family: oneOf(osObj.family, 'hardware.os.family', OS_FAMILIES), ...(osObj.version !== undefined ? { version: text(osObj.version, 'hardware.os.version', 120) } : {}) },
    ...(hwObj.driverVersion !== undefined ? { driverVersion: text(hwObj.driverVersion, 'hardware.driverVersion', 80) } : {}),
    ...(hwObj.desktopVramInUseGiB !== undefined ? { desktopVramInUseGiB: num(hwObj.desktopVramInUseGiB, 'hardware.desktopVramInUseGiB', 0, 4096) } : {}),
  };

  const rtObj = obj(raw.runtime, 'runtime');
  let speculative: IntelRuntimeConfig['speculative'];
  if (rtObj.speculative !== undefined) {
    const sp = obj(rtObj.speculative, 'runtime.speculative');
    speculative = { method: text(sp.method, 'runtime.speculative.method', 60), ...(sp.draftModel !== undefined ? { draftModel: text(sp.draftModel, 'runtime.speculative.draftModel', 200) } : {}), ...(sp.acceptanceRate !== undefined ? { acceptanceRate: num(sp.acceptanceRate, 'runtime.speculative.acceptanceRate', 0, 1) } : {}) };
  }
  let extraFlags: string[] | undefined;
  if (rtObj.extraFlags !== undefined) {
    if (!Array.isArray(rtObj.extraFlags) || rtObj.extraFlags.length > INTEL_LIMITS.flags) bad(`runtime.extraFlags must have at most ${INTEL_LIMITS.flags} items`);
    extraFlags = (rtObj.extraFlags as unknown[]).map((fl, i) => text(fl, `runtime.extraFlags[${i}]`, 120));
  }
  const runtime: IntelRuntimeConfig = {
    engine: oneOf(rtObj.engine, 'runtime.engine', ENGINES),
    version: text(rtObj.version, 'runtime.version', 160),
    backend: oneOf(rtObj.backend, 'runtime.backend', BACKENDS),
    execution: oneOf(rtObj.execution, 'runtime.execution', EXECUTIONS),
    ...(rtObj.gpuLayers !== undefined ? { gpuLayers: int(rtObj.gpuLayers, 'runtime.gpuLayers', 0, 9999) } : {}),
    ...(rtObj.kvCacheType !== undefined ? { kvCacheType: text(rtObj.kvCacheType, 'runtime.kvCacheType', 32) } : {}),
    ...(rtObj.flashAttention !== undefined ? { flashAttention: oneOf(rtObj.flashAttention, 'runtime.flashAttention', FLASH) } : {}),
    ...(rtObj.batchSize !== undefined ? { batchSize: int(rtObj.batchSize, 'runtime.batchSize', 1, 1_048_576) } : {}),
    ...(rtObj.ubatchSize !== undefined ? { ubatchSize: int(rtObj.ubatchSize, 'runtime.ubatchSize', 1, 1_048_576) } : {}),
    ...(rtObj.concurrentRequests !== undefined ? { concurrentRequests: int(rtObj.concurrentRequests, 'runtime.concurrentRequests', 1, 4096) } : {}),
    ...(speculative ? { speculative } : {}),
    ...(extraFlags ? { extraFlags } : {}),
  };

  const ctxObj = obj(raw.context, 'context');
  const context = {
    configuredTokens: int(ctxObj.configuredTokens, 'context.configuredTokens', 1, 67_108_864),
    ...(ctxObj.servedTokens !== undefined ? { servedTokens: int(ctxObj.servedTokens, 'context.servedTokens', 1, 67_108_864) } : {}),
    ...(ctxObj.nativeMaxTokens !== undefined ? { nativeMaxTokens: int(ctxObj.nativeMaxTokens, 'context.nativeMaxTokens', 1, 67_108_864) } : {}),
  };

  const outObj = obj(raw.outcome, 'outcome');
  const outcome = {
    status: oneOf(outObj.status, 'outcome.status', OUTCOMES),
    failureKind: oneOf(outObj.failureKind, 'outcome.failureKind', FAILURE_KINDS),
    summary: text(outObj.summary, 'outcome.summary', 400),
    ...(outObj.toolCallVerified !== undefined ? { toolCallVerified: optBool(outObj.toolCallVerified, 'outcome.toolCallVerified') } : {}),
    ...(outObj.visionVerified !== undefined ? { visionVerified: optBool(outObj.visionVerified, 'outcome.visionVerified') } : {}),
  };

  const wlObj = obj(raw.workload, 'workload');
  const workload = {
    method: text(wlObj.method, 'workload.method', 80),
    ...(wlObj.repetitions !== undefined ? { repetitions: int(wlObj.repetitions, 'workload.repetitions', 1, 1000) } : {}),
    ...(wlObj.outputTokens !== undefined ? { outputTokens: int(wlObj.outputTokens, 'workload.outputTokens', 1, 1_048_576) } : {}),
    ...(wlObj.warmupExcluded !== undefined ? { warmupExcluded: optBool(wlObj.warmupExcluded, 'workload.warmupExcluded') } : {}),
    ...(wlObj.description !== undefined ? { description: text(wlObj.description, 'workload.description', 300) } : {}),
  };

  const metObj = obj(raw.metrics, 'metrics');
  if (!Array.isArray(metObj.measurements) || metObj.measurements.length > INTEL_LIMITS.measurementsPerRecord) bad(`metrics.measurements must be a list of at most ${INTEL_LIMITS.measurementsPerRecord} rows`);
  const measurements: BenchmarkMeasurement[] = (metObj.measurements as unknown[]).map((m, i) => {
    const o = obj(m, `metrics.measurements[${i}]`);
    const promptTokens = int(o.promptTokens, `metrics.measurements[${i}].promptTokens`, 0, 67_108_864);
    const outputTokens = optInt(o.outputTokens, `metrics.measurements[${i}].outputTokens`, 1, 1_048_576);
    const prefillTokPerSec = optNum(o.prefillTokPerSec, `metrics.measurements[${i}].prefillTokPerSec`, 0, 1_000_000);
    const decodeTokPerSec = optNum(o.decodeTokPerSec, `metrics.measurements[${i}].decodeTokPerSec`, 0, 1_000_000);
    const ttftSeconds = optNum(o.ttftSeconds, `metrics.measurements[${i}].ttftSeconds`, 0, 86_400);
    if (prefillTokPerSec === undefined && decodeTokPerSec === undefined && ttftSeconds === undefined) bad(`metrics.measurements[${i}] must include prefillTokPerSec, decodeTokPerSec or ttftSeconds`);
    return { promptTokens, ...(outputTokens !== undefined ? { outputTokens } : {}), ...(prefillTokPerSec !== undefined ? { prefillTokPerSec } : {}), ...(decodeTokPerSec !== undefined ? { decodeTokPerSec } : {}), ...(ttftSeconds !== undefined ? { ttftSeconds } : {}) };
  });
  const metrics = {
    ...(metObj.loadSeconds !== undefined ? { loadSeconds: num(metObj.loadSeconds, 'metrics.loadSeconds', 0, 86_400) } : {}),
    ...(metObj.peakVramGiB !== undefined ? { peakVramGiB: num(metObj.peakVramGiB, 'metrics.peakVramGiB', 0, 4096, true) } : {}),
    ...(metObj.vramScope !== undefined ? { vramScope: oneOf(metObj.vramScope, 'metrics.vramScope', VRAM_SCOPE) } : {}),
    ...(metObj.peakSystemRamGiB !== undefined ? { peakSystemRamGiB: num(metObj.peakSystemRamGiB, 'metrics.peakSystemRamGiB', 0, 65536, true) } : {}),
    measurements,
  };

  const provObj = obj(raw.provenance, 'provenance');
  const evidenceTier = oneOf(provObj.evidenceTier, 'provenance.evidenceTier', EVIDENCE_TIERS);
  const sourceUrl = provObj.sourceUrl === undefined ? undefined : httpsUrl(provObj.sourceUrl, 'provenance.sourceUrl');
  if ((evidenceTier === 'published-benchmark' || evidenceTier === 'community-verified' || evidenceTier === 'community-unverified') && !sourceUrl) {
    bad(`provenance.sourceUrl is required for ${evidenceTier} evidence so every external claim can be checked`);
  }
  if ((evidenceTier === 'published-benchmark' || evidenceTier === 'community-verified') && sourceUrl && !isTraceableBenchmarkUrl(sourceUrl)) {
    bad(`provenance.sourceUrl for ${evidenceTier} must link to a specific benchmark page, discussion, PR, or file rather than a homepage or repository root`);
  }
  const measuredOnThisPc = optBool(provObj.measuredOnThisPc, 'provenance.measuredOnThisPc');
  const provOrigin: 'shipped-catalog' | 'user-catalog' | undefined = provObj.origin === undefined
    ? undefined
    : provObj.origin === 'shipped-catalog' || provObj.origin === 'user-catalog'
      ? provObj.origin
      : bad('provenance.origin must be "shipped-catalog" or "user-catalog"');
  const provenance = {
    evidenceTier,
    confidence: oneOf(provObj.confidence, 'provenance.confidence', CONFIDENCE),
    sourceName: text(provObj.sourceName, 'provenance.sourceName', 200),
    ...(sourceUrl ? { sourceUrl } : {}),
    ...(provObj.sourceReport !== undefined ? { sourceReport: text(provObj.sourceReport, 'provenance.sourceReport', 240) } : {}),
    recordedAt: isoDate(provObj.recordedAt, 'provenance.recordedAt'),
    reproducible: typeof provObj.reproducible === 'boolean' ? provObj.reproducible : bad('provenance.reproducible must be true or false'),
    ...(measuredOnThisPc !== undefined ? { measuredOnThisPc } : {}),
    ...(provOrigin ? { origin: provOrigin } : {}),
    ...(provObj.notes !== undefined ? { notes: optNotes(provObj.notes, 'provenance.notes') } : {}),
  };

  const repoVal = raw.repo === undefined ? undefined : isRepoName(raw.repo) ? raw.repo : bad('repo must be "owner/name"');
  const revVal = raw.revision === undefined ? undefined : typeof raw.revision === 'string' && HEX40.test(raw.revision) ? raw.revision.toLowerCase() : bad('revision must be a 40-hex commit');
  return {
    id: id(raw.id, 'id'),
    modelId: id(raw.modelId, 'modelId'),
    ...(repoVal ? { repo: repoVal } : {}),
    ...(revVal ? { revision: revVal } : {}),
    ...(raw.quantization !== undefined ? { quantization: text(raw.quantization, 'quantization', 40) } : {}),
    ...(raw.fileName !== undefined ? { fileName: text(raw.fileName, 'fileName', 240) } : {}),
    hardware,
    runtime,
    context,
    outcome,
    workload,
    metrics,
    provenance,
  };
}

/** Validate one *.intel.json file. Strict and total: never throws; bad entries are skipped with clear sentences. */
export function validateIntelligenceFile(raw: unknown): { file: IntelligenceFile; problems: string[] } {
  const file: IntelligenceFile = { version: INTELLIGENCE_VERSION, models: [], benchmarks: [] };
  const problems: string[] = [];
  if (!isObj(raw)) return { file, problems: ['Intelligence file must be a JSON object with version 1.'] };
  if (raw.version !== INTELLIGENCE_VERSION) return { file, problems: [`Unsupported intelligence schema version (${String(raw.version)}); this build reads version ${INTELLIGENCE_VERSION}.`] };
  if (raw.generatedAt !== undefined) {
    try { file.generatedAt = isoDate(raw.generatedAt, 'generatedAt'); } catch (e) { problems.push(`generatedAt: ${(e as Error).message}`); }
  }
  if (raw.description !== undefined) {
    try { file.description = text(raw.description, 'description', 400); } catch (e) { problems.push(`description: ${(e as Error).message}`); }
  }
  if (raw.models !== undefined) {
    if (!Array.isArray(raw.models)) problems.push('"models" must be a list.');
    else {
      if (raw.models.length > INTEL_LIMITS.modelsPerFile) problems.push(`"models" has ${raw.models.length} entries; only the first ${INTEL_LIMITS.modelsPerFile} are read.`);
      raw.models.slice(0, INTEL_LIMITS.modelsPerFile).forEach((entry, i) => {
        try { file.models.push(validateModel(obj(entry, 'model'))); }
        catch (e) { problems.push(`model[${i}]: ${e instanceof Bad ? e.message : 'could not be read'}.`); }
      });
    }
  }
  if (raw.benchmarks !== undefined) {
    if (!Array.isArray(raw.benchmarks)) problems.push('"benchmarks" must be a list.');
    else {
      const repoByModel = new Map<string, string>();
      for (const m of file.models) {
        if (m.source.kind === 'huggingface') repoByModel.set(m.id, m.source.repo);
      }
      if (raw.benchmarks.length > INTEL_LIMITS.benchmarksPerFile) problems.push(`"benchmarks" has ${raw.benchmarks.length} entries; only the first ${INTEL_LIMITS.benchmarksPerFile} are read.`);
      raw.benchmarks.slice(0, INTEL_LIMITS.benchmarksPerFile).forEach((entry, i) => {
        try {
          const b = validateBenchmark(obj(entry, 'benchmark'));
          if (!b.repo) {
            const inferredRepo = repoByModel.get(b.modelId);
            if (inferredRepo) b.repo = inferredRepo;
          }
          file.benchmarks.push(b);
        }
        catch (e) { problems.push(`benchmark[${i}]: ${e instanceof Bad ? e.message : 'could not be read'}.`); }
      });
    }
  }
  return { file, problems };
}

// ---------------------------------------------------------------------------------------------------- catalog bridge

function mapEngineBackend(engine: CatalogEngine | undefined, runNotes?: string[]): { backend: IntelBackend; execution: IntelExecution } {
  if (!engine) return { backend: 'own', execution: 'native' };
  if (engine.container) return { backend: engine.container.gpu === 'nvidia' ? 'wsl-cuda-docker' : 'wsl-rocm-docker', execution: 'docker-wsl' };
  if (engine.linked) {
    if (engine.kind === 'vllm') return { backend: 'wsl-rocm-docker', execution: 'docker-wsl' };
    if (engine.kind === 'strata') return { backend: 'hip', execution: 'native' };
    return { backend: 'own', execution: 'native' };
  }
  const route: EngineRoute | undefined = engine.native?.route;
  const joined = (runNotes ?? []).join(' ').toLowerCase();
  if (joined.includes('sycl')) return { backend: 'sycl', execution: 'native' };
  if (joined.includes('rocm') && joined.includes('linux')) return { backend: 'rocm', execution: 'native' };
  return { backend: route ?? 'own', execution: 'native' };
}

function inferOs(textStr: string): { family: IntelOsFamily; version?: string } {
  if (/ubuntu|linux|fedora|arch/i.test(textStr)) return { family: 'linux', version: /ubuntu\s+[\d.]+/i.exec(textStr)?.[0] };
  if (/macos|apple/i.test(textStr)) return { family: 'macos' };
  if (/windows|win32|win11|win10/i.test(textStr)) return { family: 'windows', version: /windows\s+[\w. ]+/i.exec(textStr)?.[0]?.trim() };
  return { family: 'unknown' };
}

function inferVramFromText(textStr: string, fallback = 0): number {
  const m = /(\d+(?:\.\d+)?)\s*Gi?B/i.exec(textStr);
  return m ? Number(m[1]) : fallback;
}

function inferVendor(textStr: string, cardVendor?: string): IntelGpuVendor {
  if (cardVendor === 'amd' || cardVendor === 'nvidia' || cardVendor === 'intel') return cardVendor;
  if (/nvidia|rtx|geforce|gtx/i.test(textStr)) return 'nvidia';
  if (/amd|radeon|rx\s*\d|r9700/i.test(textStr)) return 'amd';
  if (/intel|arc/i.test(textStr)) return 'intel';
  if (/apple|m[1-5]\s/i.test(textStr)) return 'apple';
  return 'other';
}

function catalogModelToIntel(m: CatalogModel): IntelModel {
  const hasProjector = m.files.some((f) => f.role === 'projector');
  const bytes = m.files.filter((f) => f.role === 'model' || f.role === 'shard').reduce((s, f) => s + f.bytes, 0);
  const kind: IntelModelKind = m.kind === 'text' ? (hasProjector ? 'multimodal' : 'text') : m.kind === 'speech' ? 'audio' : m.kind;
  const isMoe = /\bA\d+B\b|mixture-of-experts|flash\s+next/i.test(`${m.name} ${(m.notes ?? []).join(' ')}`);
  return {
    id: m.id,
    name: m.name,
    ...(m.family ? { family: m.family } : {}),
    kind,
    source: m.source.kind === 'huggingface' ? { kind: 'huggingface', repo: m.source.repo, revision: m.source.revision } : { kind: 'local', ...(m.source.from ? { from: m.source.from } : {}) },
    ...(isMoe ? { isMoe: true } : {}),
    modalities: kind === 'multimodal' ? ['text', 'vision'] : kind === 'text' ? ['text'] : [],
    capabilities: kind === 'text' || kind === 'multimodal' ? ['general', ...(hasProjector ? ['vision' as const] : [])] : [],
    ...(m.contextTokens ? { nativeContextTokens: m.contextTokens } : {}),
    ...(m.quantization ? { quantization: m.quantization } : {}),
    ...(bytes > 0 ? { downloadBytes: bytes } : {}),
    fileSet: m.files.map((f) => ({ path: f.path, role: f.role, bytes: f.bytes, ...(f.sha256 ? { sha256: f.sha256 } : {}) })),
    ...(m.licence ? { licence: m.licence } : {}),
    ...(m.gated !== undefined ? { gated: m.gated } : {}),
    ...(m.notes ? { notes: m.notes } : {}),
  };
}

/**
 * Project Lattice Aspect's existing CatalogView (shipped + user catalog files) into IntelModel and BenchmarkRecord lists
 * with zero duplication. Preserves measured runs, spilled runs, and published reported runs verbatim.
 */
export function recordsFromCatalog(catalog: CatalogView): { models: IntelModel[]; benchmarks: BenchmarkRecord[] } {
  const models = catalog.models.map(catalogModelToIntel);
  const engineById = new Map(catalog.engines.map((e) => [e.id, e]));
  const modelById = new Map(catalog.models.map((m) => [m.id, m]));
  const benchmarks: BenchmarkRecord[] = [];

  for (const p of catalog.profiles) {
    const eng = engineById.get(p.engine);
    const mod = modelById.get(p.model);
    if (!mod) continue;
    const repo = mod.source.kind === 'huggingface' ? mod.source.repo : undefined;
    const revision = mod.source.kind === 'huggingface' ? mod.source.revision : undefined;
    const engineKind: IntelRuntimeEngine = eng?.kind === 'openai' ? 'other' : eng?.kind ?? 'other';

    measuredRuns(p).forEach((run: MeasuredRun, idx: number) => {
      const { backend, execution } = mapEngineBackend(eng, run.notes);
      const ctx = runWindow(run, p) ?? 32768;
      const wholeCard = (run.notes ?? []).some((n) => /whole card/i.test(n));
      const toolOk = (run.notes ?? []).some((n) => /tool call came back correct/i.test(n)) ? true : (run.notes ?? []).some((n) => /no tool call came back/i.test(n)) ? false : undefined;
      benchmarks.push({
        id: `cat-${p.id}-m${idx}`,
        modelId: mod.id,
        ...(repo ? { repo } : {}),
        ...(revision ? { revision } : {}),
        ...(mod.quantization ? { quantization: mod.quantization } : {}),
        hardware: {
          gpu: { name: run.on, vendor: inferVendor(run.on, run.card?.vendor), ...(run.card?.deviceId ? { deviceId: run.card.deviceId } : {}), vramGiB: inferVramFromText(run.on, p.hardware?.minVramGiB ?? 0), count: p.hardware?.cards ?? 1 },
          os: inferOs(run.on),
        },
        runtime: {
          engine: engineKind,
          version: run.build,
          backend,
          execution,
          ...(p.settings.gpuLayers !== undefined ? { gpuLayers: p.settings.gpuLayers } : {}),
          ...(p.settings.kvCacheType ? { kvCacheType: p.settings.kvCacheType } : {}),
          ...(p.settings.flashAttention ? { flashAttention: p.settings.flashAttention } : {}),
          ...(p.settings.batch ? { batchSize: p.settings.batch } : {}),
          ...(p.settings.ubatch ? { ubatchSize: p.settings.ubatch } : {}),
          ...(p.settings.concurrentRequests ? { concurrentRequests: p.settings.concurrentRequests } : {}),
          ...(p.settings.speculative && p.settings.speculative.method !== 'none' ? { speculative: { method: p.settings.speculative.method } } : {}),
        },
        context: { configuredTokens: p.settings.contextTokens ?? ctx, servedTokens: ctx, ...(mod.contextTokens ? { nativeMaxTokens: mod.contextTokens } : {}) },
        outcome: {
          status: run.spilled ? 'spilled' : 'success',
          failureKind: run.spilled ? 'vram-oom' : 'none',
          summary: run.spilled ? `Spilled over card VRAM at ${ctx.toLocaleString('en-US')} tokens.` : `Measured on ${run.on} at ${ctx.toLocaleString('en-US')} tokens.`,
          ...(toolOk !== undefined ? { toolCallVerified: toolOk } : {}),
        },
        workload: { method: 'catalog-measured-run', repetitions: 1 },
        metrics: {
          ...(run.loadSeconds !== undefined ? { loadSeconds: run.loadSeconds } : {}),
          ...(run.vramGiB !== undefined ? { peakVramGiB: run.vramGiB, vramScope: wholeCard ? 'whole-card' : 'model-only' } : {}),
          measurements: (run.speeds ?? []).map((s) => ({ promptTokens: s.promptTokens, ...(s.prefillTokPerSec !== undefined ? { prefillTokPerSec: s.prefillTokPerSec } : {}), ...(s.decodeTokPerSec !== undefined ? { decodeTokPerSec: s.decodeTokPerSec } : {}) })),
        },
        provenance: {
          // Shipped or file-loaded catalog runs were measured on a reference PC, never assumed to be this PC (M2)
          evidenceTier: 'published-benchmark',
          measuredOnThisPc: false,
          origin: p.origin === 'shipped' ? 'shipped-catalog' : 'user-catalog',
          confidence: 'high',
          sourceName: run.by,
          ...(run.source ? { sourceReport: run.source } : {}),
          recordedAt: run.at,
          reproducible: true,
          ...(run.notes ? { notes: run.notes } : {}),
        },
      });
    });

    reportedRuns(p).forEach((run: ReportedRun, idx: number) => {
      const { backend, execution } = mapEngineBackend(eng, [run.build ?? '', run.method ?? '', ...(run.notes ?? [])]);
      const ctx = run.servedWindow ?? p.settings.contextTokens ?? 32768;
      benchmarks.push({
        id: `cat-${p.id}-r${idx}`,
        modelId: mod.id,
        ...(repo ? { repo } : {}),
        ...(revision ? { revision } : {}),
        ...(mod.quantization ? { quantization: mod.quantization } : {}),
        hardware: {
          gpu: { name: run.hardware, vendor: inferVendor(run.hardware, run.card?.vendor), ...(run.card?.deviceId ? { deviceId: run.card.deviceId } : {}), vramGiB: inferVramFromText(run.hardware, 0), count: 1 },
          os: inferOs(run.hardware),
        },
        runtime: {
          engine: engineKind,
          version: run.build ?? 'unspecified',
          backend,
          execution,
          ...(p.settings.kvCacheType ? { kvCacheType: p.settings.kvCacheType } : {}),
        },
        context: { configuredTokens: ctx, servedTokens: ctx, ...(mod.contextTokens ? { nativeMaxTokens: mod.contextTokens } : {}) },
        outcome: { status: 'success', failureKind: 'none', summary: `Published benchmark from ${run.source}.` },
        workload: { method: run.method ?? 'published-benchmark' },
        metrics: {
          measurements: run.speeds.map((s) => ({ promptTokens: s.promptTokens, ...(s.prefillTokPerSec !== undefined ? { prefillTokPerSec: s.prefillTokPerSec } : {}), ...(s.decodeTokPerSec !== undefined ? { decodeTokPerSec: s.decodeTokPerSec } : {}) })),
        },
        provenance: {
          evidenceTier: 'published-benchmark',
          confidence: run.build && run.method ? 'high' : 'medium',
          sourceName: run.source,
          sourceUrl: run.url,
          recordedAt: run.at,
          reproducible: !!(run.build && run.method),
          ...(run.notes ? { notes: run.notes } : {}),
        },
      });
    });
  }
  return { models, benchmarks };
}

/** Merge multiple intelligence collections; explicit intelligence files enrich catalog-projected models while keeping all distinct benchmark observations. */
export function mergeIntelligence(parts: ReadonlyArray<{ models: IntelModel[]; benchmarks: BenchmarkRecord[] }>): { models: IntelModel[]; benchmarks: BenchmarkRecord[] } {
  const modelMap = new Map<string, IntelModel>();
  const benchMap = new Map<string, BenchmarkRecord>();
  for (const part of parts) {
    for (const m of part.models) {
      const prev = modelMap.get(m.id);
      if (!prev) modelMap.set(m.id, m);
      else modelMap.set(m.id, { ...prev, ...m, fileSet: m.fileSet.length ? m.fileSet : prev.fileSet, capabilities: m.capabilities?.length ? m.capabilities : prev.capabilities, modalities: m.modalities?.length ? m.modalities : prev.modalities });
    }
    for (const b of part.benchmarks) {
      if (!benchMap.has(b.id)) benchMap.set(b.id, b);
    }
  }
  // Backfill missing benchmark.repo from the matched model's Hugging Face source (M1)
  const benchmarks = [...benchMap.values()].map((b) => {
    if (b.repo) return b;
    const m = modelMap.get(b.modelId);
    return m && m.source.kind === 'huggingface' ? { ...b, repo: m.source.repo } : b;
  });
  return { models: [...modelMap.values()], benchmarks };
}

// ---------------------------------------------------------------------------------------------------- metrics & conflicts

/** Extract headline decode, prefill and TTFT from one benchmark record (deepest prompt with a figure wins). */
export function headlineMetrics(r: BenchmarkRecord): { decodeTokPerSec: number | null; prefillTokPerSec: number | null; ttftSeconds: number | null; promptTokens: number | null } {
  const rows = [...r.metrics.measurements].sort((a, b) => b.promptTokens - a.promptTokens);
  const dRow = rows.find((m) => m.decodeTokPerSec !== undefined);
  const pRow = rows.find((m) => m.prefillTokPerSec !== undefined);
  const tRow = rows.find((m) => m.ttftSeconds !== undefined);
  return {
    decodeTokPerSec: dRow?.decodeTokPerSec ?? null,
    prefillTokPerSec: pRow?.prefillTokPerSec ?? null,
    ttftSeconds: tRow?.ttftSeconds ?? null,
    promptTokens: dRow?.promptTokens ?? pRow?.promptTokens ?? null,
  };
}

/**
 * Detect genuine disagreements among records targeting the same model and GPU without averaging them.
 * Surfaces differing axes (OS, backend, engine build, KV cache type, speculative method, context depth).
 */
export function detectConflicts(records: readonly BenchmarkRecord[]): BenchmarkConflict[] {
  if (records.length < 2) return [];
  const conflicts: BenchmarkConflict[] = [];
  const axesOf = (list: readonly BenchmarkRecord[]): string[] => {
    const out: string[] = [];
    if (new Set(list.map((r) => r.runtime.backend)).size > 1) out.push('backend');
    if (new Set(list.map((r) => r.runtime.version)).size > 1) out.push('engine version');
    if (new Set(list.map((r) => r.hardware.os.family)).size > 1) out.push('OS');
    if (new Set(list.map((r) => (r.runtime.kvCacheType ?? 'default').toLowerCase())).size > 1) out.push('KV cache type');
    if (new Set(list.map((r) => r.runtime.speculative?.method ?? 'none')).size > 1) out.push('speculative decoding');
    if (new Set(list.map((r) => r.context.servedTokens ?? r.context.configuredTokens)).size > 1) out.push('context length');
    return out;
  };

  const outcomes = new Set(records.map((r) => r.outcome.status));
  if (outcomes.has('success') && (outcomes.has('spilled') || outcomes.has('oom') || outcomes.has('incompatible'))) {
    const axes = axesOf(records);
    conflicts.push({
      kind: 'outcome-disagreement',
      summary: `Sources disagree on whether this configuration fits without spilling (${[...outcomes].join(' vs ')})${axes.length ? `; differs by ${axes.join(', ')}` : ''}.`,
      differingAxes: axes,
      recordIds: records.map((r) => r.id),
    });
  }

  const decodes = records.filter((r) => r.outcome.status === 'success').map((r) => ({ r, d: headlineMetrics(r).decodeTokPerSec })).filter((x): x is { r: BenchmarkRecord; d: number } => x.d !== null && x.d > 0);
  if (decodes.length >= 2) {
    const sorted = [...decodes].sort((a, b) => a.d - b.d);
    const low = sorted[0]!, high = sorted[sorted.length - 1]!;
    if ((high.d - low.d) / low.d > 0.2) {
      const axes = axesOf(decodes.map((x) => x.r));
      conflicts.push({
        kind: 'throughput-divergence',
        summary: `Measured decode speeds diverge (${low.d.toFixed(1)} vs ${high.d.toFixed(1)} tok/s across ${decodes.length} records)${axes.length ? ` — likely explained by ${axes.join(', ')}` : ''}; kept separate rather than averaged.`,
        differingAxes: axes,
        recordIds: decodes.map((x) => x.r.id),
      });
    }
  }
  return conflicts;
}

// ---------------------------------------------------------------------------------------------------- unified memory estimation & GPU matching (M6)

export interface UnifiedMemoryInput {
  weightsBytes: number | null;
  projectorBytes?: number;
  contextTokens: number;
  kvCacheType?: string;
  /** Per-token FP16 KV bytes across full-attention layers (null if architecture layer facts unknown). */
  kvPerTokenFull: number | null;
  /** Per-token FP16 KV bytes across sliding-window layers (capped at slidingWindowTokens). */
  kvPerTokenSliding?: number;
  allLayersSliding?: boolean;
  slidingWindowTokens?: number | null;
  isConstantContext?: boolean;
  /** True when the card keeps the Windows display reserve (displayReserveFor > 0): only then is the measured window term
   * (WINDOW_SCRATCH_BYTES_PER_TOKEN) part of the need, as in estimateFit. */
  windowScratch?: boolean;
  isHybridOrSsm?: boolean;
  isSparseAttention?: boolean;
  isMoe?: boolean;
  queryHeads?: number | null;
  flashAttention?: 'on' | 'off' | 'auto';
  uBatchSize?: number;
  concurrentSlots?: number;
  isUnifiedMemory?: boolean;
  backend?: IntelBackend | null;
  execution?: IntelExecution | null;
  marginBytes?: number;
}

export interface UnifiedMemoryResult {
  weightsBytes: number | null;
  kvCacheBytes: number | null;
  projectorBytes: number;
  computeMarginBytes: number;
  totalRequiredBytes: number | null;
  /** The measured per-token window term (compute buffer and shared memory), included in totalRequiredBytes. */
  windowScratchBytes: number;
  nonFaAttnScratchBytes: number;
  backendUmaWorkspaceBytes: number;
  containerUmaReserveBytes: number;
  ubatchComputeScratchBytes: number;
}

/**
 * Single unified memory estimator shared by evaluateCompatibility() and analyzeHuggingFaceRepo() (M6).
 * Composes shared/local-hardware.ts's KV_BYTES and DEFAULT_MARGIN_BYTES with architecture-aware KV
 * (sliding-window, MLA, hybrid/SSM) and conservative backend/runtime headroom terms.
 */
export function computeUnifiedMemory(input: UnifiedMemoryInput): UnifiedMemoryResult {
  const projectorBytes = input.projectorBytes ?? 0;
  const baseMargin = input.marginBytes ?? DEFAULT_MARGIN_BYTES;
  const kvKey = (input.kvCacheType ?? 'f16').toLowerCase();
  const kvPerElem = KV_BYTES[kvKey] ?? (kvKey === 'fp8' || kvKey === 'int8' ? 1 : 2);
  const kvScale = kvPerElem / 2;
  const slots = Math.max(1, Math.min(64, Math.round(input.concurrentSlots ?? DEFAULT_SLOTS)));
  const uBatchSize = Math.max(64, Math.min(8192, Math.round(input.uBatchSize ?? 512)));
  const w = Math.max(0, Math.floor(input.contextTokens));

  let kvCacheBytes: number | null = null;
  if (input.kvPerTokenFull !== null) {
    // N2: Under llama.cpp unified KV (build 12395 default), full-attention layers share `w` across slots while
    // sliding-window layers allocate `min(w, slidingWindowTokens * slots + uBatchSize)` cells.
    const swaCells = input.slidingWindowTokens && w > 0 ? Math.min(w, input.slidingWindowTokens * slots + uBatchSize) : 0;
    if (input.slidingWindowTokens && (input.kvPerTokenSliding ?? 0) > 0) {
      kvCacheBytes = (w * input.kvPerTokenFull + swaCells * (input.kvPerTokenSliding ?? 0)) * kvScale;
    } else if (input.slidingWindowTokens && input.allLayersSliding) {
      kvCacheBytes = swaCells * input.kvPerTokenFull * kvScale;
    } else {
      kvCacheBytes = w * input.kvPerTokenFull * kvScale;
    }
  }

  // M6: matches shared/local-hardware.ts estimateFit(): weights + KV + 1 GiB margin, plus windowScratchBytes (the measured
  // window term) only where the card keeps the display reserve; no unmeasured long-context scratch or hybrid state terms
  // while keeping explicit runtime-flag terms (-fa 0, -ub > 512, UMA backend/container headroom) when requested.
  const effAttnCtx = input.allLayersSliding && input.slidingWindowTokens ? Math.min(w, input.slidingWindowTokens) : w;
  const nonFaAttnScratchBytes = input.flashAttention === 'off' && !input.isConstantContext && input.queryHeads
    ? Math.round(input.queryHeads * uBatchSize * effAttnCtx * 4 * 1.1)
    : 0;
  const isRocmUma = input.isUnifiedMemory === true && (input.backend === 'rocm' || input.backend === 'hip');
  const backendUmaWorkspaceBytes = isRocmUma ? 2.5 * GIB : (input.isUnifiedMemory === true && input.backend === 'vulkan' ? 0.5 * GIB : 0);
  const isContainerExec = input.execution === 'docker-linux' || input.execution === 'docker-wsl';
  const containerUmaReserveBytes = input.isUnifiedMemory === true && isContainerExec ? 1.5 * GIB : 0;
  const ubatchComputeScratchBytes = uBatchSize > 512
    ? Math.round(((uBatchSize - 512) / 512) * (input.isMoe ? 1.25 * GIB : 0.5 * GIB))
    : 0;

  // The measured window term (WINDOW_SCRATCH_BYTES_PER_TOKEN, shared/local-hardware.ts), measured on Windows with Vulkan
  // only: part of the need only where the card keeps the display reserve (windowScratch), as in estimateFit. Not applied to
  // constant-context models, which the calibration records did not measure.
  const windowScratchBytes = input.windowScratch === true && kvCacheBytes !== null && !input.isConstantContext ? windowScratchBytesFor(w) : 0;
  const computeMarginBytes = baseMargin + nonFaAttnScratchBytes + backendUmaWorkspaceBytes + containerUmaReserveBytes + ubatchComputeScratchBytes;
  const totalRequiredBytes = input.weightsBytes !== null && kvCacheBytes !== null
    ? input.weightsBytes + projectorBytes + kvCacheBytes + windowScratchBytes + computeMarginBytes
    : null;

  return {
    weightsBytes: input.weightsBytes,
    kvCacheBytes,
    projectorBytes,
    computeMarginBytes,
    totalRequiredBytes,
    windowScratchBytes,
    nonFaAttnScratchBytes,
    backendUmaWorkspaceBytes,
    containerUmaReserveBytes,
    ubatchComputeScratchBytes,
  };
}

/** Estimate weights + KV cache + optional projector + margin using the single shared unified estimator (M6). */
export function estimateMemoryBreakdown(model: IntelModel, opts: { contextTokens: number; kvCacheType?: string; includeProjector?: boolean; marginBytes?: number; backend?: IntelBackend | null }): MemoryBreakdown {
  const lines: string[] = [];
  const modelFilesBytes = model.fileSet.filter((f) => f.role === 'model' || f.role === 'shard').reduce((s, f) => s + f.bytes, 0);
  const projectorBytes = opts.includeProjector ? model.fileSet.filter((f) => f.role === 'projector').reduce((s, f) => s + f.bytes, 0) : 0;

  let weightsBytes: number | null = null;
  if (modelFilesBytes > 0) {
    weightsBytes = modelFilesBytes;
    lines.push(`Weights from exact file size: ${gib(weightsBytes)}${model.quantization ? ` (${model.quantization})` : ''}.`);
  } else if (model.downloadBytes && model.downloadBytes > 0) {
    weightsBytes = model.downloadBytes;
    lines.push(`Weights from model download size: ${gib(weightsBytes)}.`);
  } else if (model.totalParameters && model.quantization) {
    const qKey = model.quantization.toUpperCase().replace(/^UD-/, '');
    const bpw = QUANT_BITS[qKey];
    if (bpw) {
      weightsBytes = (model.totalParameters * bpw) / 8;
      lines.push(`Weights estimated from ${(model.totalParameters / 1e9).toFixed(1)}B parameters at ~${bpw} bpw (${model.quantization}) = ${gib(weightsBytes)}.`);
    }
  }
  if (projectorBytes > 0) lines.push(`Vision projector included: ${gib(projectorBytes)}.`);

  let kvPerTokenFull: number | null = null;
  let kvPerTokenSliding = 0;
  let allLayersSliding = false;
  let slidingWindowTokens: number | null = model.slidingWindowTokens ?? null;
  if (model.arch) {
    const sw = model.arch.sliding;
    if (sw && sw.window > 0 && sw.slidingLayers > 0) {
      slidingWindowTokens = sw.window;
      if (sw.fullLayers > 0) {
        kvPerTokenFull = sw.fullLayers * sw.fullKvHeads * (sw.fullKeyLength + sw.fullValueLength) * 2;
        kvPerTokenSliding = sw.slidingLayers * sw.slidingKvHeads * (sw.slidingKeyLength + sw.slidingValueLength) * 2;
      } else {
        kvPerTokenFull = sw.slidingLayers * sw.slidingKvHeads * (sw.slidingKeyLength + sw.slidingValueLength) * 2;
        allLayersSliding = true;
      }
    } else {
      const { layers, kvHeads, keyLength, valueLength } = model.arch;
      const perLayerFp16 = kvHeads * (keyLength + valueLength) * 2;
      if (model.attentionType === 'hybrid-linear' && model.fullAttentionInterval && model.fullAttentionInterval > 1) {
        kvPerTokenFull = Math.max(1, Math.floor(layers / model.fullAttentionInterval)) * perLayerFp16;
      } else if (model.attentionType === 'sliding-window' && model.slidingWindowTokens && model.fullAttentionInterval && model.fullAttentionInterval > 1) {
        const fullL = Math.max(1, Math.round(layers / model.fullAttentionInterval));
        kvPerTokenFull = fullL * perLayerFp16;
        kvPerTokenSliding = Math.max(0, layers - fullL) * perLayerFp16;
      } else {
        kvPerTokenFull = layers * perLayerFp16;
        allLayersSliding = model.attentionType === 'sliding-window' && !!model.slidingWindowTokens;
      }
    }
  }

  const unified = computeUnifiedMemory({
    weightsBytes,
    projectorBytes,
    contextTokens: opts.contextTokens,
    kvCacheType: opts.kvCacheType,
    kvPerTokenFull,
    kvPerTokenSliding,
    allLayersSliding,
    slidingWindowTokens,
    isHybridOrSsm: model.attentionType === 'hybrid-linear',
    isSparseAttention: model.attentionType === 'hybrid-linear' || model.attentionType === 'sliding-window' || model.attentionType === 'mla',
    isMoe: model.isMoe === true,
    backend: opts.backend,
    marginBytes: opts.marginBytes,
  });

  const kvKey = (opts.kvCacheType ?? 'f16').toLowerCase();
  if (unified.kvCacheBytes !== null) {
    lines.push(`KV cache estimated at ${opts.contextTokens.toLocaleString('en-US')} tokens (${kvKey}) = ${gib(unified.kvCacheBytes)}.`);
  } else {
    lines.push('KV cache cannot be computed analytically without GGUF layer metadata (layers, KV heads, head dimensions).');
  }
  if (unified.totalRequiredBytes !== null) {
    lines.push(`Estimated total resident VRAM (incl. ${gib(unified.computeMarginBytes)} runtime margin): ${gib(unified.totalRequiredBytes)}.`);
  }
  return {
    weightsBytes,
    kvCacheBytes: unified.kvCacheBytes,
    projectorBytes,
    marginBytes: unified.computeMarginBytes,
    totalRequiredBytes: unified.totalRequiredBytes,
    basis: unified.totalRequiredBytes !== null ? 'estimated' : 'unknown',
    lines,
  };
}

// ---------------------------------------------------------------------------------------------------- compatibility classifier

/** Canonical GPU model name normalization shared across compatibility checks (M6). */
export function normalizeGpuModel(name: string): string {
  return name
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\b(nvidia|amd|intel|apple|geforce|radeon|ai\s+pro|pro\s+w)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Match a benchmark GPU snapshot against a detected GpuFact: PCI deviceId + vendor first, then exact normalized model equality (M6). */
export function gpuMatchesCard(snap: IntelGpuSnapshot, card: GpuFact): boolean {
  const vendorMatches = snap.vendor === card.vendor || (snap.vendor === 'apple' && card.vendor === 'other');
  if (!vendorMatches) return false;
  if (snap.deviceId && card.deviceId) return snap.deviceId.toLowerCase() === card.deviceId.toLowerCase();
  const normSnap = normalizeGpuModel(snap.name);
  const normCard = normalizeGpuModel(card.name);
  return normSnap.length > 0 && normSnap === normCard;
}

function backendCompatibleWithGpu(backend: IntelBackend | undefined, card: GpuFact | undefined): { ok: boolean; reason?: string } {
  if (!backend || !card) return { ok: true };
  if ((backend === 'cuda' || backend === 'wsl-cuda-docker') && card.vendor !== 'nvidia') return { ok: false, reason: `${backend} requires an NVIDIA GPU; ${card.name} is ${card.vendor.toUpperCase()}.` };
  if ((backend === 'rocm' || backend === 'hip' || backend === 'wsl-rocm-docker') && card.vendor !== 'amd') return { ok: false, reason: `${backend} requires an AMD GPU; ${card.name} is ${card.vendor.toUpperCase()}.` };
  if (backend === 'sycl' && card.vendor !== 'intel') return { ok: false, reason: `SYCL requires an Intel GPU; ${card.name} is ${card.vendor.toUpperCase()}.` };
  if (backend === 'metal' && card.vendor !== 'other') return { ok: false, reason: 'Metal is available on Apple Silicon only.' };
  return { ok: true };
}

/**
 * Deterministic 7-state Hardware Compatibility Classifier.
 * Evaluates a model + context window + optional backend/engine against detected hardware and all known benchmark records.
 */
export function evaluateCompatibility(req: CompatibilityRequest, hardware: HardwareProfile | null, allRecords: readonly BenchmarkRecord[]): CompatibilityEvaluation {
  const { model, contextTokens } = req;
  const discreteCards = hardware ? hardware.gpus.filter((g) => g.integrated.value !== true) : [];
  const chosenCard: GpuFact | undefined = req.gpuId
    ? discreteCards.find((g) => g.id === req.gpuId || g.deviceId?.toLowerCase() === req.gpuId?.toLowerCase())
    : [...discreteCards].sort((a, b) => (b.dedicatedFreeBytes.value ?? b.dedicatedTotalBytes.value ?? 0) - (a.dedicatedFreeBytes.value ?? a.dedicatedTotalBytes.value ?? 0))[0];

  const modelRecords = allRecords.filter((r) => r.modelId === model.id || (model.source.kind === 'huggingface' && r.repo && r.repo.toLowerCase() === model.source.repo.toLowerCase() && (!model.quantization || !r.quantization || r.quantization.toLowerCase() === model.quantization.toLowerCase())));
  const matchingRecords = chosenCard ? modelRecords.filter((r) => gpuMatchesCard(r.hardware.gpu, chosenCard)) : [];
  const otherHardwareRecords = chosenCard ? modelRecords.filter((r) => !gpuMatchesCard(r.hardware.gpu, chosenCard)) : modelRecords;
  const backendFilter = (r: BenchmarkRecord) => (!req.backend || r.runtime.backend === req.backend) && (!req.engine || r.runtime.engine === req.engine);
  const scopedMatches = matchingRecords.filter(backendFilter);
  const conflicts = detectConflicts(matchingRecords);

  const mem = estimateMemoryBreakdown(model, { contextTokens, kvCacheType: req.kvCacheType, includeProjector: req.includeProjector });
  const cannotKnow: string[] = [
    'Real-world prompt quality, tool-calling reliability, and long-context recall require testing on your actual workload.',
  ];
  const alternatives: CompatibilityAlternative[] = [];

  const base = {
    modelId: model.id,
    modelName: model.name,
    ...(model.quantization ? { quantization: model.quantization } : {}),
    gpuName: chosenCard?.name ?? null,
    gpuDeviceId: chosenCard?.deviceId ?? null,
    requestedContextTokens: contextTokens,
    backend: req.backend ?? scopedMatches[0]?.runtime.backend ?? null,
    matchingRecords,
    otherHardwareRecords,
    conflicts,
    alternatives,
    cannotKnow,
  };
  const emptyPerf = { decodeTokPerSec: null, prefillTokPerSec: null, ttftSeconds: null, promptTokens: null, tokPerSecPerGiB: null, fromRecordId: null };

  // 1. Hard incompatibilities (independent of measurements)
  const maxAllowedCtx = model.extendedContextTokens ?? model.nativeContextTokens;
  if (maxAllowedCtx && contextTokens > maxAllowedCtx) {
    alternatives.push({ label: `Use ${maxAllowedCtx.toLocaleString('en-US')} context`, reason: 'Largest context window supported by this model.', suggestedContextTokens: maxAllowedCtx });
    return { ...base, verifiedContextTokens: null, status: 'incompatible', evidenceTier: 'analytical-estimate', confidence: 'high', headline: `Incompatible: requested ${contextTokens.toLocaleString('en-US')} tokens exceeds ${model.name}'s maximum context window (${maxAllowedCtx.toLocaleString('en-US')} tokens).`, performance: emptyPerf, memory: mem };
  }
  if (req.engine === 'vllm' && (!req.backend || req.backend === 'vulkan' || req.backend === 'rocm' || req.backend === 'cuda') && hardware?.platform === 'win32') {
    alternatives.push({ label: 'Run vLLM via WSL2 / Docker Desktop', reason: 'vLLM does not run natively on Windows; use the WSL2 GPU bridge.', suggestedBackend: chosenCard?.vendor === 'amd' ? 'wsl-rocm-docker' : 'wsl-cuda-docker' });
    return { ...base, verifiedContextTokens: null, status: 'incompatible', evidenceTier: 'analytical-estimate', confidence: 'high', headline: 'Incompatible: vLLM does not support native Windows execution (requires WSL2/Docker).', performance: emptyPerf, memory: mem };
  }
  const routeCheck = backendCompatibleWithGpu(req.backend, chosenCard);
  if (!routeCheck.ok) {
    alternatives.push({ label: 'Switch to Vulkan backend', reason: 'llama.cpp Vulkan runs natively across AMD, NVIDIA, and Intel GPUs on Windows.', suggestedBackend: 'vulkan' });
    return { ...base, verifiedContextTokens: null, status: 'incompatible', evidenceTier: 'analytical-estimate', confidence: 'high', headline: `Incompatible: ${routeCheck.reason}`, performance: emptyPerf, memory: mem };
  }

  // 2. Startup / prerequisite failure on exact card + backend (distinct from hardware incompatibility!)
  const prereqFail = scopedMatches.find((r) => r.outcome.status === 'runtime-failure' && (r.outcome.failureKind === 'missing-prerequisite' || r.outcome.failureKind === 'config-error'));
  if (prereqFail && !scopedMatches.some((r) => r.outcome.status === 'success')) {
    alternatives.push({ label: 'Use llama.cpp Vulkan backend', reason: 'Works on Windows without requiring the AMD HIP SDK or CUDA toolkit.', suggestedBackend: 'vulkan' });
    return {
      ...base,
      verifiedContextTokens: null,
      status: 'unknown',
      evidenceTier: prereqFail.provenance.evidenceTier,
      confidence: prereqFail.provenance.confidence,
      headline: `Runtime prerequisite missing (not a hardware incompatibility): ${prereqFail.outcome.summary}`,
      startupIssue: { failureKind: prereqFail.outcome.failureKind, summary: prereqFail.outcome.summary, recordId: prereqFail.id },
      performance: emptyPerf,
      memory: mem,
    };
  }

  // 3. Exact-card spill evidence at <= requestedContextTokens overrides optimistic estimates
  const spilledHere = scopedMatches
    .filter((r) => r.outcome.status === 'spilled' && (r.context.servedTokens ?? r.context.configuredTokens) <= contextTokens)
    .sort((a, b) => (a.context.servedTokens ?? a.context.configuredTokens) - (b.context.servedTokens ?? b.context.configuredTokens))[0];
  if (spilledHere) {
    const m = headlineMetrics(spilledHere);
    const spCtx = spilledHere.context.servedTokens ?? spilledHere.context.configuredTokens;
    const shorterSuccess = scopedMatches.filter((r) => r.outcome.status === 'success' && (r.context.servedTokens ?? r.context.configuredTokens) < spCtx).sort((a, b) => (b.context.servedTokens ?? b.context.configuredTokens) - (a.context.servedTokens ?? a.context.configuredTokens))[0];
    if (shorterSuccess) {
      const okCtx = shorterSuccess.context.servedTokens ?? shorterSuccess.context.configuredTokens;
      alternatives.push({ label: `Lower context to ${okCtx.toLocaleString('en-US')} tokens`, reason: `Verified GPU-resident on ${chosenCard!.name} at ${okCtx.toLocaleString('en-US')} tokens.`, suggestedContextTokens: okCtx });
    }
    if ((req.kvCacheType ?? 'f16').toLowerCase() === 'f16') {
      alternatives.push({ label: 'Try q8_0 KV cache quantization', reason: 'Cuts KV cache memory roughly in half (requires re-verification for tool-calling accuracy).', suggestedKvCacheType: 'q8_0' });
    }
    const vramUsed = spilledHere.metrics.peakVramGiB;
    return {
      ...base,
      verifiedContextTokens: spCtx,
      status: 'cpu-offload-required',
      evidenceTier: spilledHere.provenance.evidenceTier,
      confidence: spilledHere.provenance.confidence,
      headline: `CPU offload / VRAM spill measured on ${chosenCard!.name} at ${spCtx.toLocaleString('en-US')} tokens${m.decodeTokPerSec !== null ? ` (slowed to ${m.decodeTokPerSec} tok/s)` : ''}.`,
      performance: { ...m, tokPerSecPerGiB: m.decodeTokPerSec && vramUsed ? Number((m.decodeTokPerSec / vramUsed).toFixed(2)) : null, fromRecordId: spilledHere.id },
      memory: { ...mem, basis: 'measured', ...(vramUsed ? { totalRequiredBytes: Math.round(vramUsed * GIB) } : {}) },
    };
  }

  // 4. Verified working on THIS PC at >= requestedContextTokens (M2: requires measuredOnThisPc === true)
  const rankByEvidence = (a: BenchmarkRecord, b: BenchmarkRecord) => EVIDENCE_RANK[a.provenance.evidenceTier] - EVIDENCE_RANK[b.provenance.evidenceTier] || (a.context.servedTokens ?? a.context.configuredTokens) - (b.context.servedTokens ?? b.context.configuredTokens);
  const coveringSuccess = scopedMatches.filter((r) => r.outcome.status === 'success' && (r.context.servedTokens ?? r.context.configuredTokens) >= contextTokens).sort(rankByEvidence);
  const localVerified = coveringSuccess.find((r) => r.provenance.evidenceTier === 'first-party-local' && r.provenance.measuredOnThisPc === true && r.metrics.measurements.length > 0);
  if (localVerified) {
    const m = headlineMetrics(localVerified);
    const vramUsed = localVerified.metrics.peakVramGiB;
    const served = localVerified.context.servedTokens ?? localVerified.context.configuredTokens;
    return {
      ...base,
      verifiedContextTokens: served,
      backend: localVerified.runtime.backend,
      status: 'verified-working',
      evidenceTier: 'first-party-local',
      confidence: localVerified.provenance.confidence,
      headline: `Verified working locally on this PC (${chosenCard!.name}, ${localVerified.runtime.backend}) at ${served.toLocaleString('en-US')} tokens${m.decodeTokPerSec !== null ? ` — ${m.decodeTokPerSec} tok/s decode` : ''}.`,
      performance: { ...m, tokPerSecPerGiB: m.decodeTokPerSec && vramUsed ? Number((m.decodeTokPerSec / vramUsed).toFixed(2)) : null, fromRecordId: localVerified.id },
      memory: { ...mem, basis: vramUsed ? 'measured' : mem.basis, ...(vramUsed ? { totalRequiredBytes: Math.round(vramUsed * GIB) } : {}) },
    };
  }

  // 5. Credible benchmark on matching card elsewhere (includes shipped reference runs and external benchmarks, M2)
  const publishedBench = coveringSuccess.find((r) => (r.provenance.evidenceTier === 'first-party-local' || r.provenance.evidenceTier === 'published-benchmark' || r.provenance.evidenceTier === 'community-verified') && r.metrics.measurements.length > 0);
  if (publishedBench) {
    const m = headlineMetrics(publishedBench);
    const vramUsed = publishedBench.metrics.peakVramGiB;
    const served = publishedBench.context.servedTokens ?? publishedBench.context.configuredTokens;
    const diffOs = hardware && publishedBench.hardware.os.family !== 'unknown' && ((hardware.platform === 'win32' && publishedBench.hardware.os.family !== 'windows') || (hardware.platform === 'linux' && publishedBench.hardware.os.family !== 'linux'));
    return {
      ...base,
      verifiedContextTokens: served,
      backend: publishedBench.runtime.backend,
      status: 'benchmark-available',
      evidenceTier: publishedBench.provenance.evidenceTier,
      confidence: publishedBench.provenance.confidence,
      headline: `Measured on the same card elsewhere (${chosenCard!.name}, ${publishedBench.provenance.sourceName})${diffOs ? ` on ${publishedBench.hardware.os.family}` : ''}${m.decodeTokPerSec !== null ? ` — ${m.decodeTokPerSec} tok/s` : ''}.`,
      performance: { ...m, tokPerSecPerGiB: m.decodeTokPerSec && vramUsed ? Number((m.decodeTokPerSec / vramUsed).toFixed(2)) : null, fromRecordId: publishedBench.id },
      memory: { ...mem, basis: vramUsed ? 'measured' : mem.basis, ...(vramUsed ? { totalRequiredBytes: Math.round(vramUsed * GIB) } : {}) },
    };
  }

  // 6. Reported working (boot-only local verification without throughput metrics, or community-unverified report)
  const reported = coveringSuccess[0];
  if (reported) {
    const m = headlineMetrics(reported);
    const vramUsed = reported.metrics.peakVramGiB;
    const served = reported.context.servedTokens ?? reported.context.configuredTokens;
    return {
      ...base,
      verifiedContextTokens: served,
      backend: reported.runtime.backend,
      status: 'reported-working',
      evidenceTier: reported.provenance.evidenceTier,
      confidence: reported.provenance.confidence,
      headline: `Reported working on ${chosenCard!.name} at ${served.toLocaleString('en-US')} tokens (${reported.provenance.sourceName}); full throughput benchmark unavailable.`,
      performance: { ...m, tokPerSecPerGiB: m.decodeTokPerSec && vramUsed ? Number((m.decodeTokPerSec / vramUsed).toFixed(2)) : null, fromRecordId: reported.id },
      memory: { ...mem, basis: vramUsed ? 'measured' : mem.basis, ...(vramUsed ? { totalRequiredBytes: Math.round(vramUsed * GIB) } : {}) },
    };
  }

  // Note shorter-context measurement on this exact card so we NEVER silently extrapolate it
  const shorterOnCard = scopedMatches.filter((r) => r.outcome.status === 'success' && (r.context.servedTokens ?? r.context.configuredTokens) < contextTokens).sort((a, b) => (b.context.servedTokens ?? b.context.configuredTokens) - (a.context.servedTokens ?? a.context.configuredTokens))[0];
  const contextMismatchNote = shorterOnCard ? `A benchmark exists at ${(shorterOnCard.context.servedTokens ?? shorterOnCard.context.configuredTokens).toLocaleString('en-US')} tokens, which is shorter than the requested ${contextTokens.toLocaleString('en-US')} tokens and is NOT extrapolated.` : undefined;

  // 7. Analytical compatibility evaluation against hardware (strictly never promoted to verified/benchmarked)
  if (!hardware || !chosenCard) {
    return { ...base, verifiedContextTokens: null, status: 'unknown', evidenceTier: 'none', confidence: 'none', headline: 'Unknown: hardware profile has not been read yet, or no discrete GPU was detected.', performance: { ...emptyPerf, ...(contextMismatchNote ? { contextMismatchNote } : {}) }, memory: mem };
  }

  // Check if any measurement on another card gives a known resident footprint at this window
  const otherCardMem = otherHardwareRecords.find((r) => r.outcome.status === 'success' && (r.context.servedTokens ?? r.context.configuredTokens) >= contextTokens && r.metrics.peakVramGiB && r.metrics.vramScope !== 'whole-card');
  const allFitCards = fitCards(hardware);
  const fitCard: FitCard = allFitCards.find((c) => c.id === chosenCard.id) ?? {
    id: chosenCard.id, name: chosenCard.name, vendor: chosenCard.vendor,
    totalBytes: chosenCard.dedicatedTotalBytes.value, freeBytes: chosenCard.dedicatedFreeBytes.value, integrated: chosenCard.integrated.value,
    ...(chosenCard.drivesDisplay ? { drivesDisplay: chosenCard.drivesDisplay.value } : {}),
    ...(hardware.platform ? { platform: hardware.platform } : {}),
  };
  const desktopFallback = assumedDesktopFor(fitCard);
  const availBase = fitCard.freeBytes !== null ? fitCard.freeBytes : fitCard.totalBytes !== null ? Math.max(0, fitCard.totalBytes - desktopFallback) : null;
  const availCardBytes = availBase !== null ? Math.max(0, availBase - displayReserveFor(fitCard)) : null;
  const sysFreeBytes = hardware.memory.freeBytes.value ?? hardware.memory.totalBytes.value;
  const evalCards: FitCard[] = req.allowMultiGpuSplit ? allFitCards.filter((c) => c.integrated !== true) : [fitCard];
  // Build FitArch consistently with estimateMemoryBreakdown so sliding-window and hybrid-interval models agree with estimateFit
  let evalArch: FitArch | null = null;
  if (model.arch) {
    if (model.arch.sliding) {
      evalArch = model.arch;
    } else if (model.attentionType === 'sliding-window' && model.slidingWindowTokens) {
      const { layers, kvHeads, keyLength, valueLength } = model.arch;
      const fullL = model.fullAttentionInterval && model.fullAttentionInterval > 1 ? Math.max(1, Math.round(layers / model.fullAttentionInterval)) : 0;
      const slideL = Math.max(0, layers - fullL);
      evalArch = slideL > 0
        ? { ...model.arch, sliding: { window: model.slidingWindowTokens, fullLayers: fullL, fullKvHeads: fullL > 0 ? kvHeads : 0, fullKeyLength: keyLength, fullValueLength: valueLength, slidingLayers: slideL, slidingKvHeads: kvHeads, slidingKeyLength: keyLength, slidingValueLength: valueLength } }
        : model.arch;
    } else if (model.attentionType === 'hybrid-linear' && model.fullAttentionInterval && model.fullAttentionInterval > 1) {
      const { layers, kvHeads, keyLength, valueLength } = model.arch;
      const attnL = Math.max(1, Math.floor(layers / model.fullAttentionInterval));
      evalArch = { layers: attnL, kvHeads, keyLength, valueLength };
    } else {
      evalArch = model.arch;
    }
  }
  const reqSlots = Math.max(1, Math.floor(req.slots ?? DEFAULT_SLOTS));
  const modelFiles = model.fileSet.filter((f) => f.role === 'model');
  const singleModelFile = modelFiles.length === 1 && modelFiles[0]!.sha256 ? modelFiles[0]! : null;
  // M4: Same-card calibration holds and conditioned spills agree with windowLadder / windowChoices / openView / modelFit / analyzer.
  if (singleModelFile && chosenCard.deviceId) {
    const calBytes = (mem.weightsBytes ?? singleModelFile.bytes) + mem.projectorBytes;
    const cal = calibrationVerdictFor({
      query: {
        bytes: calBytes,
        sha256: singleModelFile.sha256,
        vendor: chosenCard.vendor,
        deviceId: chosenCard.deviceId,
        backend: req.backend ?? 'vulkan',
        kvCacheType: req.kvCacheType ?? 'f16',
        ...(req.flashAttention !== undefined ? { flashAttention: req.flashAttention } : {}),
        ubatch: req.ubatch ?? 512,
        slots: reqSlots,
        hasSliding: !!evalArch?.sliding,
        hasRecurrent: isRecurrentArch(model.architecture, model.attentionType === 'hybrid-linear'),
        ...(req.loadMode !== undefined ? { loadMode: req.loadMode } : {}),
        ...(req.build !== undefined ? { build: req.build } : {}),
      },
      window: contextTokens,
      currentFreeBytes: chosenCard.dedicatedFreeBytes.value,
      cardName: chosenCard.name,
    });
    if (cal.kind === 'spill') {
      const vramUsed = cal.run.vramGiB;
      return {
        ...base,
        verifiedContextTokens: cal.run.window,
        status: 'cpu-offload-required',
        evidenceTier: 'first-party-local',
        confidence: 'high',
        headline: cal.headline,
        performance: {
          ...emptyPerf,
          ...(cal.run.decodeTokPerSec !== undefined ? { decodeTokPerSec: cal.run.decodeTokPerSec, tokPerSecPerGiB: Number((cal.run.decodeTokPerSec / vramUsed).toFixed(2)) } : {}),
          fromRecordId: cal.run.id,
        },
        memory: { ...mem, basis: 'measured', totalRequiredBytes: Math.round(vramUsed * GIB), lines: [...mem.lines, cal.line] },
      };
    }
    if (cal.kind === 'hold') {
      const vramUsed = cal.run.vramGiB;
      return {
        ...base,
        verifiedContextTokens: contextTokens,
        backend: cal.run.backend,
        status: 'benchmark-available',
        evidenceTier: 'first-party-local',
        confidence: 'high',
        headline: cal.headline,
        performance: {
          ...emptyPerf,
          ...(cal.run.decodeTokPerSec !== undefined ? { decodeTokPerSec: cal.run.decodeTokPerSec, tokPerSecPerGiB: Number((cal.run.decodeTokPerSec / vramUsed).toFixed(2)) } : {}),
          fromRecordId: cal.run.id,
        },
        memory: { ...mem, basis: 'measured', totalRequiredBytes: cal.vramBytes, lines: [...mem.lines, cal.line] },
      };
    }
  }
  const fit = estimateFit({
    fileBytes: mem.weightsBytes ? mem.weightsBytes + mem.projectorBytes : null,
    parameters: model.totalParameters ?? null,
    quantization: model.quantization ?? null,
    contextTokens,
    arch: evalArch,
    contextBytes: !evalArch && otherCardMem?.metrics.peakVramGiB && mem.weightsBytes ? Math.max(0, otherCardMem.metrics.peakVramGiB * GIB - mem.weightsBytes) : null,
    contextFrom: otherCardMem ? `measured resident VRAM (${otherCardMem.metrics.peakVramGiB} GiB) on ${otherCardMem.hardware.gpu.name}` : undefined,
    kvCacheType: req.kvCacheType,
    slots: reqSlots,
    systemFreeBytes: sysFreeBytes,
  }, evalCards);

  const effectiveNeed = fit.needBytes !== null ? fit.needBytes + DEFAULT_MARGIN_BYTES : null;
  const hashNote = !singleModelFile ? ['Estimate only: no verified single-file SHA-256 was supplied, so same-card measured calibration runs were not matched.'] : [];
  const updatedMem: MemoryBreakdown = { ...mem, kvCacheBytes: fit.kvBytes ?? mem.kvCacheBytes, totalRequiredBytes: effectiveNeed, lines: [...mem.lines, ...fit.lines, ...hashNote] };
  cannotKnow.push('Speed (prefill, decode, and TTFT) is unknown until measured on this GPU and backend.');
  if (evalCards.some((c) => c.drivesDisplay === true)) cannotKnow.push(DISPLAY_CARD_CAUTION);
  if (evalCards.some((c) => displayReserveFor(c) > 0)) cannotKnow.push(WINDOWS_DISPLAY_RESERVE_CAVEAT);

  if (fit.verdict === 'fits' && fit.tight) {
    return { ...base, verifiedContextTokens: null, status: 'estimated-compatible', evidenceTier: 'analytical-estimate', confidence: 'low', tight: true, headline: `${fit.headline} (speed unknown; never verified on this card).`, performance: { ...emptyPerf, ...(contextMismatchNote ? { contextMismatchNote } : {}) }, memory: updatedMem };
  }
  if (fit.verdict === 'fits') {
    return { ...base, verifiedContextTokens: null, status: 'estimated-compatible', evidenceTier: 'analytical-estimate', confidence: 'medium', headline: `Estimated compatible on ${chosenCard.name} at ${contextTokens.toLocaleString('en-US')} tokens (speed unknown; never verified on this card).`, performance: { ...emptyPerf, ...(contextMismatchNote ? { contextMismatchNote } : {}) }, memory: updatedMem };
  }
  if (fit.verdict === 'weights-fit') {
    return { ...base, verifiedContextTokens: null, status: 'unknown', evidenceTier: 'analytical-estimate', confidence: 'low', headline: `Unknown at ${contextTokens.toLocaleString('en-US')} tokens: weights fit ${chosenCard.name}, but KV cache size cannot be verified without layer metadata or a local test.`, performance: { ...emptyPerf, ...(contextMismatchNote ? { contextMismatchNote } : {}) }, memory: updatedMem };
  }
  if (fit.verdict === 'no') {
    const ramUsable = sysFreeBytes !== null ? Math.max(0, sysFreeBytes - SYSTEM_RESERVE_BYTES) : 0;
    const totalBudget = (availCardBytes ?? 0) + ramUsable;
    if (effectiveNeed !== null && totalBudget >= effectiveNeed) {
      if (mem.weightsBytes !== null && availCardBytes !== null && mem.weightsBytes <= availCardBytes && contextTokens > 32768) {
        alternatives.push({ label: 'Try a smaller context window or q8_0 KV cache', reason: 'Weights fit VRAM; reducing KV cache size may avoid CPU offloading.', suggestedKvCacheType: 'q8_0' });
      } else {
        alternatives.push({ label: 'Choose a smaller quantization (e.g., Q4_K_M or IQ4_XS)', reason: `Current weights (${mem.weightsBytes ? gib(mem.weightsBytes) : 'unknown'}) exceed ${chosenCard.name}'s usable VRAM.` });
      }
      return { ...base, verifiedContextTokens: null, status: 'cpu-offload-required', evidenceTier: 'analytical-estimate', confidence: 'medium', headline: `CPU offload required on ${chosenCard.name}: estimated need (${gib(effectiveNeed)}) exceeds single-GPU usable VRAM; can spill into system RAM with substantial speed loss.`, performance: { ...emptyPerf, ...(contextMismatchNote ? { contextMismatchNote } : {}) }, memory: updatedMem };
    }
    return { ...base, verifiedContextTokens: null, status: 'incompatible', evidenceTier: 'analytical-estimate', confidence: 'high', headline: `Incompatible with available memory: estimated need (${effectiveNeed ? gib(effectiveNeed) : 'unknown'}) exceeds ${chosenCard.name} VRAM plus available system RAM.`, performance: { ...emptyPerf, ...(contextMismatchNote ? { contextMismatchNote } : {}) }, memory: updatedMem };
  }
  return { ...base, verifiedContextTokens: null, status: 'unknown', evidenceTier: 'none', confidence: 'none', headline: 'Unknown: insufficient model or hardware metadata to judge compatibility.', performance: { ...emptyPerf, ...(contextMismatchNote ? { contextMismatchNote } : {}) }, memory: updatedMem };
}

// ---------------------------------------------------------------------------------------------------- table & agent queries

function sortRows(rows: CompatibilityRow[], sortBy: CompatibilitySortKey = 'compatibility', sortDir: 'asc' | 'desc' = 'asc'): CompatibilityRow[] {
  const dir = sortDir === 'desc' ? -1 : 1;
  const numCmp = (a: number | null, b: number | null) => {
    if (a === null && b === null) return 0;
    if (a === null) return 1;
    if (b === null) return -1;
    return (a - b) * dir;
  };
  return [...rows].sort((a, b) => {
    switch (sortBy) {
      case 'decode': return numCmp(a.decodeTokPerSec, b.decodeTokPerSec);
      case 'prefill': return numCmp(a.prefillTokPerSec, b.prefillTokPerSec);
      case 'efficiency': return numCmp(a.tokPerSecPerGiB, b.tokPerSecPerGiB);
      case 'context': return (a.contextTokens - b.contextTokens) * dir;
      case 'vram': return numCmp(a.vramGiB, b.vramGiB);
      case 'evidence': return ((a.evidenceTier === 'none' ? 9 : EVIDENCE_RANK[a.evidenceTier]) - (b.evidenceTier === 'none' ? 9 : EVIDENCE_RANK[b.evidenceTier])) * dir;
      case 'name': return a.modelName.localeCompare(b.modelName) * dir;
      default: return (COMPATIBILITY_RANK[a.status] - COMPATIBILITY_RANK[b.status]) * dir || (b.decodeTokPerSec ?? -1) - (a.decodeTokPerSec ?? -1);
    }
  });
}

/**
 * Query the Compatibility & Benchmark Table for any of the four Cockpit views:
 * 'my-hardware', 'all-hardware', 'my-benchmarks', or 'community'.
 */
export function queryCompatibilityTable(data: { models: readonly IntelModel[]; benchmarks: readonly BenchmarkRecord[] }, hardware: HardwareProfile | null, filter: CompatibilityFilter): CompatibilityRow[] {
  const modelMap = new Map(data.models.map((m) => [m.id, m]));
  let rows: CompatibilityRow[] = [];

  if (filter.view === 'my-hardware') {
    const ctx = filter.minContextTokens ?? 131072;
    const cards = hardware ? hardware.gpus.filter((g) => g.integrated.value !== true) : [];
    const targetCards = filter.gpuId ? cards.filter((g) => g.id === filter.gpuId || g.deviceId?.toLowerCase() === filter.gpuId?.toLowerCase()) : cards.length ? [cards[0]!] : [undefined];
    const filterFa = filter.flashAttention ?? planFlashAttention({ capabilities: filter.capabilities }).value;
    for (const card of targetCards) {
      for (const m of data.models) {
        const ev = evaluateCompatibility({
          model: m, contextTokens: ctx, ...(card ? { gpuId: card.id } : {}), ...(filter.backend ? { backend: filter.backend } : {}),
          ...(filterFa ? { flashAttention: filterFa } : {}), ...(filter.slots !== undefined ? { slots: filter.slots } : {}),
        }, hardware, data.benchmarks);
        const topRec = ev.performance.fromRecordId ? data.benchmarks.find((r) => r.id === ev.performance.fromRecordId) : ev.matchingRecords[0];
        const vramGiB = ev.memory.totalRequiredBytes !== null ? Number((ev.memory.totalRequiredBytes / GIB).toFixed(1)) : null;
        rows.push({
          rowId: `my-${card?.id ?? 'none'}-${m.id}-${ctx}`,
          modelId: m.id,
          modelName: m.name,
          family: m.family ?? null,
          quantization: m.quantization ?? null,
          isMoe: !!m.isMoe,
          capabilities: m.capabilities ?? [],
          gpuName: card?.name ?? 'Unread GPU',
          gpuVendor: card?.vendor ?? 'other',
          gpuDeviceId: card?.deviceId ?? null,
          gpuVramGiB: card?.dedicatedTotalBytes.value ? Number((card.dedicatedTotalBytes.value / GIB).toFixed(1)) : null,
          backend: ev.backend,
          engine: topRec?.runtime.engine ?? m.supportedRuntimes?.[0] ?? null,
          contextTokens: ev.verifiedContextTokens ?? ctx,
          status: ev.status,
          evidenceTier: ev.evidenceTier,
          decodeTokPerSec: ev.performance.decodeTokPerSec,
          prefillTokPerSec: ev.performance.prefillTokPerSec,
          vramGiB,
          vramIsMeasured: ev.memory.basis === 'measured',
          tokPerSecPerGiB: ev.performance.tokPerSecPerGiB,
          sourceName: topRec?.provenance.sourceName ?? (ev.evidenceTier === 'analytical-estimate' ? 'Memory analysis' : 'No evidence'),
          ...(topRec?.provenance.sourceUrl ? { sourceUrl: topRec.provenance.sourceUrl } : {}),
          ...(topRec?.provenance.recordedAt ? { recordedAt: topRec.provenance.recordedAt } : {}),
          hasConflicts: ev.conflicts.length > 0,
          conflictCount: ev.conflicts.length,
          evaluation: ev,
          ...(topRec ? { record: topRec } : {}),
        });
      }
    }
  } else {
    const records = data.benchmarks.filter((r) => {
      if (filter.view === 'my-benchmarks') return r.provenance.evidenceTier === 'first-party-local' && r.provenance.measuredOnThisPc === true;
      if (filter.view === 'community') return r.provenance.evidenceTier !== 'first-party-local' && r.provenance.evidenceTier !== 'analytical-estimate';
      return true;
    });
    const byGroup = new Map<string, BenchmarkRecord[]>();
    for (const r of records) {
      const k = `${r.modelId}::${r.hardware.gpu.deviceId ?? r.hardware.gpu.name}`;
      byGroup.set(k, [...(byGroup.get(k) ?? []), r]);
    }
    rows = records.map((r) => {
      const m = modelMap.get(r.modelId);
      const hm = headlineMetrics(r);
      const groupConflicts = detectConflicts(byGroup.get(`${r.modelId}::${r.hardware.gpu.deviceId ?? r.hardware.gpu.name}`) ?? []);
      const status: CompatibilityStatus = r.outcome.status === 'spilled' ? 'cpu-offload-required'
        : r.outcome.status === 'incompatible' || r.outcome.status === 'oom' ? 'incompatible'
          : r.outcome.status === 'runtime-failure' ? 'unknown'
            // Lattice Aspect's own runs on another computer are benchmarks to the reader: only this PC's verify anything here (M2)
            : r.provenance.evidenceTier === 'first-party-local' ? (!r.metrics.measurements.length ? 'reported-working' : r.provenance.measuredOnThisPc === true ? 'verified-working' : 'benchmark-available')
              : r.provenance.evidenceTier === 'published-benchmark' || r.provenance.evidenceTier === 'community-verified' ? 'benchmark-available'
                : 'reported-working';
      const vram = r.metrics.peakVramGiB ?? null;
      return {
        rowId: r.id,
        modelId: r.modelId,
        modelName: m?.name ?? r.modelId,
        family: m?.family ?? null,
        quantization: r.quantization ?? m?.quantization ?? null,
        isMoe: !!m?.isMoe,
        capabilities: m?.capabilities ?? [],
        gpuName: r.hardware.gpu.name,
        gpuVendor: r.hardware.gpu.vendor,
        gpuDeviceId: r.hardware.gpu.deviceId ?? null,
        gpuVramGiB: r.hardware.gpu.vramGiB,
        backend: r.runtime.backend,
        engine: r.runtime.engine,
        contextTokens: r.context.servedTokens ?? r.context.configuredTokens,
        status,
        evidenceTier: r.provenance.evidenceTier,
        decodeTokPerSec: hm.decodeTokPerSec,
        prefillTokPerSec: hm.prefillTokPerSec,
        vramGiB: vram,
        vramIsMeasured: vram !== null,
        tokPerSecPerGiB: hm.decodeTokPerSec !== null && vram && vram > 0 ? Number((hm.decodeTokPerSec / vram).toFixed(2)) : null,
        sourceName: r.provenance.sourceName,
        ...(r.provenance.sourceUrl ? { sourceUrl: r.provenance.sourceUrl } : {}),
        recordedAt: r.provenance.recordedAt,
        hasConflicts: groupConflicts.length > 0,
        conflictCount: groupConflicts.length,
        record: r,
      };
    });
  }

  // Apply common filters
  const filtered = rows.filter((row) => {
    if (filter.gpuQuery && !row.gpuName.toLowerCase().includes(filter.gpuQuery.toLowerCase()) && row.gpuDeviceId !== filter.gpuQuery.toLowerCase()) return false;
    if (filter.family && (!row.family || !row.family.toLowerCase().includes(filter.family.toLowerCase()))) return false;
    if (filter.backend && row.backend !== filter.backend) return false;
    if (filter.quantization && (!row.quantization || !row.quantization.toLowerCase().includes(filter.quantization.toLowerCase()))) return false;
    if (filter.capability && !row.capabilities.includes(filter.capability)) return false;
    if (filter.minContextTokens !== undefined && row.contextTokens < filter.minContextTokens) return false;
    if (filter.maxVramGiB !== undefined && row.vramGiB !== null && row.vramGiB > filter.maxVramGiB) return false;
    if (filter.statuses?.length && !filter.statuses.includes(row.status)) return false;
    if (filter.evidenceTiers?.length && (row.evidenceTier === 'none' || !filter.evidenceTiers.includes(row.evidenceTier))) return false;
    if (filter.gpuResidentOnly && (row.status === 'cpu-offload-required' || row.status === 'incompatible' || row.status === 'unknown')) return false;
    return true;
  });

  return sortRows(filtered, filter.sortBy ?? 'compatibility', filter.sortDir ?? 'asc');
}

export interface AgentModelQuery {
  gpuId?: string;
  capability?: IntelCapability;
  minContextTokens?: number;
  gpuResidentOnly?: boolean;
  sortBy?: 'decode' | 'efficiency' | 'compatibility';
  limit?: number;
}

/** Structured, read-only query helper for Lattice Aspect agents and voice assistants (never invents numbers). */
export function rankModelsForAgent(data: { models: readonly IntelModel[]; benchmarks: readonly BenchmarkRecord[] }, hardware: HardwareProfile | null, query: AgentModelQuery = {}): { gpu: string | null; requestedContextTokens: number; results: CompatibilityRow[]; caveats: string[] } {
  const ctx = query.minContextTokens ?? 131072;
  const rows = queryCompatibilityTable(data, hardware, {
    view: 'my-hardware',
    ...(query.gpuId ? { gpuId: query.gpuId } : {}),
    ...(query.capability ? { capability: query.capability } : {}),
    minContextTokens: ctx,
    gpuResidentOnly: query.gpuResidentOnly ?? true,
    sortBy: query.sortBy ?? 'decode',
    sortDir: query.sortBy === 'compatibility' ? 'asc' : 'desc',
  });
  const limited = rows.slice(0, query.limit ?? 5);
  const caveats: string[] = [];
  if (!hardware) caveats.push('Hardware has not been read yet, so compatibility could not be evaluated.');
  if (!limited.length) caveats.push(`No cataloged model satisfied all constraints at ${ctx.toLocaleString('en-US')} tokens without CPU offloading.`);
  if (limited.some((r) => r.decodeTokPerSec === null)) caveats.push('Some matching models are estimated compatible only and have no measured speed yet.');
  return { gpu: limited[0]?.gpuName ?? hardware?.gpus.find((g) => g.integrated.value !== true)?.name ?? null, requestedContextTokens: ctx, results: limited, caveats };
}

/** Side-by-side comparison of specific models on the user's hardware at a chosen context window. */
export function compareModelsForHardware(data: { models: readonly IntelModel[]; benchmarks: readonly BenchmarkRecord[] }, hardware: HardwareProfile | null, modelIds: readonly string[], opts: { contextTokens?: number; gpuId?: string; backend?: IntelBackend; flashAttention?: FlashAttention; capabilities?: { flashAttention: boolean } | null; slots?: number } = {}): CompatibilityEvaluation[] {
  const ctx = opts.contextTokens ?? 131072;
  const compareFa = opts.flashAttention ?? planFlashAttention({ capabilities: opts.capabilities }).value;
  return modelIds
    .map((mid) => data.models.find((m) => m.id === mid))
    .filter((m): m is IntelModel => !!m)
    .map((model) => evaluateCompatibility({
      model, contextTokens: ctx, ...(opts.gpuId ? { gpuId: opts.gpuId } : {}), ...(opts.backend ? { backend: opts.backend } : {}),
      ...(compareFa ? { flashAttention: compareFa } : {}), ...(opts.slots !== undefined ? { slots: opts.slots } : {}),
    }, hardware, data.benchmarks));
}

// ---------------------------------------------------------------------------------------------------- community sanitizer

/**
 * Prepare a first-party benchmark record for future opt-in community submission.
 * Refuses private/local-only models without a public Hugging Face repository + 40-hex commit, strips local file paths,
 * report names, OS build strings, CPU identifiers, driver strings and free-text notes.
 */
export function sanitizeForCommunity(record: BenchmarkRecord, model?: IntelModel): { ok: true; submission: CommunitySubmission } | { ok: false; reason: string } {
  const repo = record.repo ?? (model?.source.kind === 'huggingface' ? model.source.repo : undefined);
  const revision = record.revision ?? (model?.source.kind === 'huggingface' ? model.source.revision : undefined);
  if (!repo || !revision || !HEX40.test(revision)) {
    return { ok: false, reason: 'Only public Hugging Face models pinned to an immutable 40-hex commit can be shared to the community benchmark network.' };
  }
  if (!record.provenance.reproducible) {
    return { ok: false, reason: 'This record is missing reproducibility metadata and cannot be submitted.' };
  }
  const primaryFile = model?.fileSet.find((f) => f.role === 'model' || f.role === 'shard');
  const stripped: string[] = [];
  if (record.provenance.sourceReport) stripped.push('provenance.sourceReport');
  if (record.provenance.notes?.length) stripped.push('provenance.notes');
  if (record.hardware.cpu) stripped.push('hardware.cpu');
  if (record.hardware.os.version) stripped.push('hardware.os.version');
  if (record.hardware.driverVersion) stripped.push('hardware.driverVersion');
  if (record.runtime.extraFlags?.length) stripped.push('runtime.extraFlags');

  return {
    ok: true,
    submission: {
      schemaVersion: 1,
      submittedAt: new Date().toISOString(),
      model: {
        repo,
        revision: revision.toLowerCase(),
        ...(record.fileName ? { fileName: record.fileName.split(/[\\/]/).pop() } : primaryFile ? { fileName: primaryFile.path.split('/').pop() } : {}),
        ...(record.quantization ?? model?.quantization ? { quantization: record.quantization ?? model?.quantization } : {}),
        ...(primaryFile?.sha256 ? { sha256: primaryFile.sha256 } : {}),
      },
      hardware: {
        gpuName: record.hardware.gpu.name,
        gpuVendor: record.hardware.gpu.vendor,
        ...(record.hardware.gpu.deviceId ? { gpuDeviceId: record.hardware.gpu.deviceId } : {}),
        gpuVramGiB: record.hardware.gpu.vramGiB,
        gpuCount: record.hardware.gpu.count ?? 1,
        ...(record.hardware.systemRamGiB !== undefined ? { systemRamGiB: record.hardware.systemRamGiB } : {}),
        osFamily: record.hardware.os.family,
      },
      runtime: {
        engine: record.runtime.engine,
        version: record.runtime.version,
        backend: record.runtime.backend,
        execution: record.runtime.execution,
        ...(record.runtime.gpuLayers !== undefined ? { gpuLayers: record.runtime.gpuLayers } : {}),
        ...(record.runtime.kvCacheType ? { kvCacheType: record.runtime.kvCacheType } : {}),
        ...(record.runtime.flashAttention ? { flashAttention: record.runtime.flashAttention } : {}),
        ...(record.runtime.concurrentRequests !== undefined ? { concurrentRequests: record.runtime.concurrentRequests } : {}),
        ...(record.runtime.speculative ? { speculativeMethod: record.runtime.speculative.method } : {}),
      },
      context: { configuredTokens: record.context.configuredTokens, ...(record.context.servedTokens !== undefined ? { servedTokens: record.context.servedTokens } : {}) },
      outcome: { status: record.outcome.status, failureKind: record.outcome.failureKind, ...(record.outcome.toolCallVerified !== undefined ? { toolCallVerified: record.outcome.toolCallVerified } : {}), ...(record.outcome.visionVerified !== undefined ? { visionVerified: record.outcome.visionVerified } : {}) },
      workload: { method: record.workload.method, ...(record.workload.repetitions !== undefined ? { repetitions: record.workload.repetitions } : {}), ...(record.workload.outputTokens !== undefined ? { outputTokens: record.workload.outputTokens } : {}), ...(record.workload.warmupExcluded !== undefined ? { warmupExcluded: record.workload.warmupExcluded } : {}) },
      metrics: {
        ...(record.metrics.loadSeconds !== undefined ? { loadSeconds: record.metrics.loadSeconds } : {}),
        ...(record.metrics.peakVramGiB !== undefined ? { peakVramGiB: record.metrics.peakVramGiB } : {}),
        ...(record.metrics.vramScope ? { vramScope: record.metrics.vramScope } : {}),
        ...(record.metrics.peakSystemRamGiB !== undefined ? { peakSystemRamGiB: record.metrics.peakSystemRamGiB } : {}),
        measurements: record.metrics.measurements,
      },
      privacyStripped: stripped,
    },
  };
}
