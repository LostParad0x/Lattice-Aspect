/**
 * The hardware profile for local models (upgrade plan 4.1, 2026-11-10; docs/research/local-backends-windows.md §4) and
 * the one pure function that answers "is this model likely to fit". Every fact carries where it came from; a fact that
 * could not be read is null with its reason, never a guess. The fit answer shows its arithmetic and says plainly what
 * cannot be known without loading the model.
 */

/** Where a fact came from. Each source's trustworthiness is written beside it in server/local/hardware.ts. */
export type FactSource = 'nvidia-smi' | 'dxgi-registry' | 'class-registry' | 'gpu-counters' | 'display-config' | 'cim' | 'vulkaninfo' | 'name' | 'node-os' | 'system32' | 'environment' | 'none';

export const SOURCE_LABEL: Record<FactSource, string> = {
  'nvidia-smi': 'nvidia-smi (the NVIDIA driver)',
  'dxgi-registry': "Windows' DirectX adapter record",
  'class-registry': "the display driver's registry entry",
  'gpu-counters': "Windows' GPU memory counters",
  'display-config': "Windows' active display configuration (QueryDisplayConfig)",
  cim: 'Win32_VideoController',
  vulkaninfo: 'vulkaninfo',
  name: "the adapter's name",
  'node-os': "Windows' memory status",
  system32: 'driver files in System32',
  environment: 'environment variables',
  none: 'not read',
};

/** One fact: its value (null when it could not be read), where it came from, and a note when it needs one. */
export interface Fact<T> { value: T | null; source: FactSource; note?: string }
export const unknownFact = <T>(note: string): Fact<T> => ({ value: null, source: 'none', note });

export type GpuVendor = 'nvidia' | 'amd' | 'intel' | 'other';

export interface GpuFact {
  /** Stable within one reading: vendor id, device id and position. */
  id: string;
  name: string;
  vendor: GpuVendor;
  vendorId: string | null;
  deviceId: string | null;
  driver: string | null;
  /** The processor's own graphics: its "memory" is shared system RAM, so it is left out of every fit. */
  integrated: Fact<boolean>;
  /** Whether this adapter currently drives an active display output (read from Windows QueryDisplayConfig active paths
   * joined by adapter LUID; null/absent when unreadable, never inferred from memory in use). */
  drivesDisplay?: Fact<boolean>;
  dedicatedTotalBytes: Fact<number>;
  dedicatedUsedBytes: Fact<number>;
  dedicatedFreeBytes: Fact<number>;
}

/** An acceleration route a backend can use, judged without running a model. Only a backend's own device list proves it. */
export interface AccelRoute {
  name: 'CUDA' | 'Vulkan' | 'HIP' | 'DirectML' | 'CPU';
  state: 'available' | 'not-found' | 'unknown';
  evidence: string;
  source: FactSource;
}

/** One source the reading tried: a command, a file check or Node's own figures. */
export interface SourceRun { name: string; state: 'read' | 'absent' | 'failed' | 'timed-out' | 'skipped'; detail?: string }

export interface HardwareProfile {
  /** As of: when the reading finished. */
  at: string;
  tookMs: number;
  platform: string;
  gpus: GpuFact[];
  /** Adapters not counted (a virtual monitor, Microsoft's basic display driver), each with why. */
  left: Array<{ name: string; why: string }>;
  memory: { totalBytes: Fact<number>; freeBytes: Fact<number> };
  routes: AccelRoute[];
  sources: SourceRun[];
  notes: string[];
}

// ------------------------------------------------------------------------------------------------------------- fit

const GIB = 1024 ** 3;
export const gib = (bytes: number): string => `${(bytes / GIB).toFixed(1)} GiB`;
const tokens = (n: number) => n.toLocaleString('en-US');

/** llama.cpp's own default margin per device with --fit (1,024 MiB; research §4, from its --help). Covers observed
 * compute/driver residuals of 0.00–0.52 GiB on headless Vulkan runs (A1-*, A2a-*, A2b-*, B-llama31-8b-4k, C-*). */
export const DEFAULT_MARGIN_BYTES = GIB;

/**
 * Plain caution shown whenever a card drives an active display (`drivesDisplay === true`), with or without the reserve
 * below. History: on 2026-11-24 (the owner & Orion) the general display reserve was dropped on the reading that the RTX 4080
 * SUPER's early spills came from its heavy desktop (three 1440p displays and Wallpaper Engine). Sessions A3c and A3d the
 * same evening (one monitor, no Wallpaper Engine) refuted that reading: the desktop's memory fell by 1.6 GiB and the
 * models took exactly that, but the free memory that could not be used stayed between 2.10 and 2.21 GiB. The owner then
 * decided to keep 2.2 GiB back as measured (WINDOWS_DISPLAY_RESERVE_BYTES; docs/DECISIONS.md).
 */
export const DISPLAY_CARD_CAUTION = 'This card also drives a display. On the one display card measured (an NVIDIA RTX 4080 SUPER under Windows) about 2.2 GiB of the free memory reported could not be used, with one monitor as with three; other cards driving a display were not measured, so Windows may spill into system RAM earlier than the free memory shown suggests.';

/**
 * Memory a llama-server takes per token of window beyond the weights and the KV cache (2,048 bytes = 2 MiB per 1,024
 * tokens), measured at llama.cpp build 12395's defaults (`-ub 512`, `-np 1`, flash attention on or auto), on Windows
 * with Vulkan only (2026-11-24 calibration, runs.jsonl). It is added ONLY where the display reserve applies (NVIDIA,
 * drives a display, Windows, free memory read: windowScratchFor), because the 2.2 GiB kept back there was measured
 * against what models really took, which holds this term. Everywhere else the need stays weights + KV cache, as before:
 * the general 1.0 GiB margin already covers it, and adding it there would refuse a run that held (A2a-qwen35-4b-256k on
 * the headless R9700 left 0.235 GiB, and the term with the margin would read 0.43 GiB short). What it is made of:
 * - 1,024 bytes per token of compute buffer: llama-server's own "compute buffer size" lines grow by exactly 32 MiB per
 *   32,768 tokens on every architecture measured (Llama 3.1 8B 120/148/180/244 MiB at 4K/32K/64K/128K, B-* and A1-*;
 *   Qwen3.5 4B 83 to 335 MiB from 4K to 256K, C-qwen35-4b-4k, A1-*, A1b-*; Qwen3.5 9B 116 to 368 MiB, C-qwen35-9b-*;
 *   Qwen3.6 35B A3B 80 to 332 MiB, C2-*; Gemma 4 26B A4B 104.5 to 356.5 MiB, C2-gemma4-*). The same lines on the RTX 4080
 *   SUPER (A3c-*, A3d-*) are identical to the R9700's.
 * - 1,024 bytes per token of shared GPU memory the server takes on the card's counter even when nothing spills
 *   (`cardSharedDeltaBytes`): Qwen3.5 4B 0.101/0.132/0.195/0.257/0.320 GiB at 32K/64K/128K/192K/256K (A1-*, A1b-*),
 *   Llama 3.1 8B 0.036/0.063/0.095/0.157 GiB at 4K/32K/64K/128K (B-llama31-8b-4k, A1-*), Qwen3.5 9B, Qwen3.6 35B A3B and
 *   Gemma 4 the same slope (C-*, C2-*); on the RTX 4080 SUPER 0.122/0.162/0.222/0.284 GiB for the 4B (A3c-*).
 * The fixed parts beside them (the compute buffer's base, the driver's own allocations, a hybrid model's recurrent state)
 * are not added: against the file's size they come out between -0.17 GiB (Qwen3.5 9B, whose token embeddings stay in
 * host memory) and +0.32 GiB (Qwen3.5 4B, whose tied embeddings go to the card), so no one figure is supported, and the
 * 1.0 GiB margin keeps covering them. A larger micro-batch or flash attention off take more than this (B-llama31-8b-ub-*,
 * B-llama31-8b-fa-*); those are not modelled here.
 */
export const WINDOW_SCRATCH_BYTES_PER_TOKEN = 2048;

/** The window term for `contextTokens` (WINDOW_SCRATCH_BYTES_PER_TOKEN per token). */
export function windowScratchBytesFor(contextTokens: number): number {
  return Math.max(0, Math.floor(contextTokens)) * WINDOW_SCRATCH_BYTES_PER_TOKEN;
}

/** The window term for a model on this card: windowScratchBytesFor ONLY where the display reserve applies
 * (displayReserveFor > 0), 0 everywhere else. */
export function windowScratchFor(card: Parameters<typeof displayReserveFor>[0], contextTokens: number): number {
  return displayReserveFor(card) > 0 ? windowScratchBytesFor(contextTokens) : 0;
}

/**
 * Unusable VRAM on an NVIDIA card driving a display under Windows (1.2 GiB), kept beside the 1.0 GiB margin ONLY when
 * `vendor === 'nvidia' && drivesDisplay === true && platform === 'win32'` (AMD and Intel display cards were not measured
 * and keep none). With the margin, 2.2 GiB of nvidia-smi's free memory is kept back on that card: the owner's decision of
 * 2026-11-24 ("Yes, 2.2 as measured"; docs/DECISIONS.md). The margin itself is unchanged for every other use.
 *
 * The measurement, in the app's own `nvidia-smi memory.free` unit (`total - reserved - used`; driver 621.24 reserves
 * 331 MiB, environment.json): free memory before each run less what the model really took on the card (its dedicated
 * plus its shared GPU memory). Across two desktop states on the RTX 4080 SUPER (three monitors and Wallpaper Engine,
 * session A3; one monitor, sessions A3c and A3d) every run that left 2.21 GiB or more held (A3-llama31-8b-32k 2.21, the
 * closest) and every run that left 2.10 GiB or less spilled (A3d-q35-4b-224k 2.10, the closest). The R9700 holding the
 * same free pool with no display (A2a-*) held to 98.3 % of the card.
 *
 * What the estimator's need does NOT reproduce: a model's real take on the RTX 4080 SUPER differs from the same model's on
 * the R9700 at the same window by -0.07 to +0.69 GiB when it holds (Qwen3.5 4B -0.07 to +0.13, Qwen3.5 9B +0.23 to +0.69,
 * Llama 3.1 8B +0.40 and +0.42 at 32,768: A3-*, A3c-* against A1-*), with no one figure per card, and the take read
 * during a spill is larger again. The need here is the file, the KV cache and WINDOW_SCRATCH_BYTES_PER_TOKEN, so against the
 * measured line three spilled runs read as fitting on the estimate alone (A3-q35-4b-192k with 0.03 GiB of room left,
 * A3d-q35-9b-160k with 0.16 GiB, A3d-q35-4b-224k with 0.47 GiB); no setting of the reserve separates every run
 * (A3d-q35-4b-224k needs more than 2.675 GiB kept back, A3-llama31-8b-32k, which held, allows at most 2.617 GiB). For
 * these exact files on this card the measured spills in CALIBRATION_RUNS still refuse them. The acceptance test over the
 * records (local-hardware-reserve.test.ts) lists them.
 *
 * Caveat: measured only on an NVIDIA card driving the desktop under Windows with llama.cpp Vulkan; whether the 2.2 GiB
 * belongs to driving a display, to NVIDIA's driver or to Vulkan is not separable from these runs. It was measured against
 * free memory read from nvidia-smi, never against a total less an assumed desktop, so it is not applied when free memory
 * was not read (the 3.0 GiB desktop fallback stands alone there, as before).
 */
export const WINDOWS_DISPLAY_RESERVE_BYTES = 1.2 * GIB;
export const WINDOWS_DISPLAY_RESERVE_CAVEAT = 'On an NVIDIA card driving a Windows display, 2.2 GiB of its free memory is kept back (the 1.0 GiB margin and a 1.2 GiB display reserve) and the need counts llama.cpp\'s buffers that grow with the window (2 MiB per 1,024 tokens), both as measured on an RTX 4080 SUPER under Windows with llama.cpp Vulkan only; CUDA and AMD or Intel cards driving a display have not been measured.';

/**
 * "Tight, may spill" (the owner, 2026-11-24): on the reserve case only (displayReserveFor > 0), an estimate
 * that fits with less than 0.5 GiB of room left after the 2.2 GiB kept back. 0.5 GiB is the estimate's measured error on
 * that card: the three spilled RTX 4080 SUPER runs it reads as a fit had 0.03, 0.16 and 0.47 GiB of room left
 * (A3-q35-4b-192k, A3d-q35-9b-160k, A3d-q35-4b-224k), and the one held run inside it had 0.42 (A3-llama31-8b-32k). Such a
 * window still fits (verdict 'fits' with `tight: true`), is offered for the person to choose, and is never the window the
 * app picks by itself. A measured record of the exact file on that card (CALIBRATION_RUNS) still wins either way.
 */
export const TIGHT_ROOM_BYTES = 0.5 * GIB;
export const TIGHT_LABEL = 'Tight, may spill';
export const TIGHT_WORDS = 'Tight, may spill: the estimate is within its 0.5 GiB error of the point where this card spilled in measurements, so this window is offered but never chosen for you.';

/** The Windows display reserve for a card: WINDOWS_DISPLAY_RESERVE_BYTES ONLY when `vendor === 'nvidia' && drivesDisplay
 * === true` on Windows (`platform === 'win32'`) and its free memory was read (`freeBytes !== null`). AMD, Intel, unknown,
 * headless, non-Windows, or free memory not read returns 0. */
export function displayReserveFor(card: { vendor?: GpuVendor; drivesDisplay?: boolean | null; platform?: string; freeBytes?: number | null }): number {
  return card.vendor === 'nvidia' && card.drivesDisplay === true && card.platform === 'win32' && card.freeBytes !== null ? WINDOWS_DISPLAY_RESERVE_BYTES : 0;
}

/** Fallback desktop assumption (3.0 GiB, matching main's DESKTOP_ASSUMED_BYTES) used ONLY when a card's real free memory
 * was not read (`freeBytes === null`) and the card is not known to be headless (`drivesDisplay !== false`). */
export const DESKTOP_FALLBACK_BYTES = 3 * GIB;

/** Threshold for flagging a refused fit as "at the edge" (L1: within 0.1 GiB of the line). */
export const EDGE_SHORTFALL_BYTES = 0.1 * GIB;

/** Free-memory tolerance (N1) for letting a same-card measured hold win over an estimate: currentFree >= runFree - 0.1 GiB. */
export const MEASURED_HOLD_TOLERANCE_BYTES = 0.1 * GIB;

/**
 * Default parallel request slots opened by llama-server build 12395 (19f31e61b) when -np is unset (`-np -1 = auto`,
 * `kv_unified = true`). Verified empirically on Gemma 4 26B A4B at -c 131072 on the R9700 (2026-11-24):
 * `n_parallel = 4, kv_unified = true`, non-SWA KV = 2,560 MiB (131,072 cells shared), SWA KV = 900 MiB (4,608 cells =
 * 1,024 * 4 + 512, +600 MiB over -np 1). Header-only profiles set this explicitly so estimate and launch cannot disagree.
 */
export const DEFAULT_SLOTS = 4;

/**
 * llama.cpp's default micro-batch cells (n_ubatch = 512) added to a sliding-window layer's ring buffer
 * (`n_swa_cells = min(context, sliding_window * slots + 512)`). Verified to the exact byte across all 6 Gemma 4 26B A4B
 * -np 1 runs (1,536 cells = 1,024 * 1 + 512 -> 300 MiB SWA) and the default 4-slot run (4,608 cells = 1,024 * 4 + 512 ->
 * 900 MiB SWA).
 */
export const SWA_UBATCH_CELLS = 512;

/**
 * Approximate bits per weight of a whole model file at each llama.cpp quantisation (its quantize tool's own size table,
 * rounded). Used only when the file size is not known; a file size always wins.
 */
export const QUANT_BITS: Record<string, number> = {
  F32: 32, F16: 16, BF16: 16, Q8_0: 8.5, Q6_K: 6.56, Q5_1: 6, Q5_K_M: 5.69, Q5_K_S: 5.54, Q5_0: 5.5, Q4_1: 5, Q4_K_M: 4.89, Q4_K_S: 4.58,
  Q4_0: 4.5, IQ4_NL: 4.5, IQ4_XS: 4.25, MXFP4: 4.25, Q3_K_L: 4.27, Q3_K_M: 3.91, IQ3_M: 3.7, Q3_K_S: 3.5, IQ3_S: 3.44, IQ3_XS: 3.3,
  IQ3_XXS: 3.06, Q2_K: 3.0, IQ2_M: 2.7, IQ2_S: 2.5, IQ2_XS: 2.31, IQ2_XXS: 2.06, IQ1_M: 1.75, IQ1_S: 1.56,
};

/** Bytes per element of each KV cache type llama.cpp offers (f16 is its default; q8_0 is about half). */
export const KV_BYTES: Record<string, number> = { f32: 4, f16: 2, bf16: 2, q8_0: 34 / 32, q5_1: 24 / 32, q5_0: 22 / 32, q4_1: 20 / 32, q4_0: 18 / 32, iq4_nl: 18 / 32 };

/** The quantisation named in a model id or file name ("qwen3-8b-Q4_K_M.gguf" → Q4_K_M), or undefined. */
export function quantFromName(name: string | undefined | null): string | undefined {
  if (!name) return undefined;
  const keys = Object.keys(QUANT_BITS).sort((a, b) => b.length - a.length);
  const upper = name.toUpperCase();
  for (const k of keys) if (new RegExp(`(^|[^A-Z0-9])${k}([^A-Z0-9]|$)`).test(upper)) return k;
  return undefined;
}

/** A parameter count as written by Ollama and LM Studio ("7.6B", "27B", "350M") → a number, or undefined. */
export function parseParameterCount(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value !== 'string') return undefined;
  const m = /^\s*([\d.]+)\s*([KMBT])\s*$/i.exec(value);
  if (!m) return undefined;
  const n = Number(m[1]), scale = { K: 1e3, M: 1e6, B: 1e9, T: 1e12 }[(m[2] ?? '').toUpperCase() as 'K' | 'M' | 'B' | 'T'];
  return Number.isFinite(n) && n > 0 ? n * scale : undefined;
}

/** Per-layer KV breakdown for architectures whose GGUF header declares sliding-window attention (SWA) layers. */
export interface SlidingWindowSpec {
  /** Attention sliding window length in tokens (<arch>.attention.sliding_window). */
  window: number;
  /** Full-attention layers holding KV across the whole context window (0 when all layers are sliding). */
  fullLayers: number;
  /** Average KV heads per full-attention layer (0 when fullLayers === 0). */
  fullKvHeads: number;
  /** Key head dimension for full-attention layers. */
  fullKeyLength: number;
  /** Value head dimension for full-attention layers. */
  fullValueLength: number;
  /** Sliding-window layers whose KV ring buffer is capped at min(context, window + SWA_UBATCH_CELLS). */
  slidingLayers: number;
  /** Average KV heads per sliding-window layer. */
  slidingKvHeads: number;
  /** Key head dimension for sliding-window layers (may differ from fullKeyLength, e.g. Gemma 4: 256 vs 512). */
  slidingKeyLength: number;
  /** Value head dimension for sliding-window layers. */
  slidingValueLength: number;
}

export interface FitArch {
  layers: number;
  kvHeads: number;
  keyLength: number;
  valueLength: number;
  /** Present when the GGUF header identifies sliding-window attention layers (verified in C2-gemma4-26b-a4b-*). */
  sliding?: SlidingWindowSpec;
}

/** What the fit needs to know about a model. Only what is given is used; nothing is filled in by guessing. */
export interface FitInput {
  /** Bytes on disk of every part of the model, plus any mmproj. Weights ≈ this. */
  fileBytes?: number | null;
  /** Used with the quantisation only when there is no file size. */
  parameters?: number | null;
  quantization?: string | null;
  contextTokens: number;
  /** From the model's GGUF header (block_count, attention.head_count_kv, key_length, value_length, plus sliding-window
   * layout when declared). Absent, the KV cache is unknown, and the answer says so instead of guessing. */
  arch?: FitArch | null;
  /** The context's memory when it is known another way than the header's layer facts (the window choice, 2026-11-22): from
   * a run measured on a card, its memory there less the file's size. Used only when arch is absent; contextFrom says how,
   * in words, and is put in the answer's lines. */
  contextBytes?: number | null;
  contextFrom?: string;
  kvCacheType?: string;
  /** Parallel request slots (-np); defaults to DEFAULT_SLOTS (4, llama-server build 12395 auto) for sliding-window KV scaling (N2). */
  slots?: number;
  marginBytesPerCard?: number;
  /** For the note about keeping layers in system RAM. */
  systemFreeBytes?: number | null;
}

export interface FitCard {
  id: string;
  name: string;
  vendor: GpuVendor;
  totalBytes: number | null;
  freeBytes: number | null;
  integrated: boolean | null;
  /** True when Windows QueryDisplayConfig reports an active display path on this adapter; false when headless;
   * null/undefined when unreadable or non-Windows (keeps legacy 0 display reserve). */
  drivesDisplay?: boolean | null;
  /** Host platform from HardwareProfile (e.g. 'win32'). Windows display reserve applies only on 'win32'. */
  platform?: string;
}

export interface FitAnswer {
  /** fits: on one card, everything computed. split: only across cards. weights-fit: the weights and margin fit but the
   * context's memory is unknown. no: does not fit in video memory. unknown: not enough is known to say. */
  verdict: 'fits' | 'split' | 'weights-fit' | 'no' | 'unknown';
  headline: string;
  placement: { kind: 'one-card'; cards: string[] } | { kind: 'split'; cards: string[] } | null;
  weightsBytes: number | null;
  kvBytes: number | null;
  /** The window term (WINDOW_SCRATCH_BYTES_PER_TOKEN) on the card the model would go on: counted only where that card keeps
   * the display reserve and the KV cache was counted from the header; 0 otherwise. */
  scratchBytes: number;
  /** What the model is estimated to take on the card: weights + KV cache + scratchBytes; null when the weights are
   * unknown. Every surface that shows a need shows this one. */
  needBytes: number | null;
  /** True when the verdict is 'fits' on the reserve case with less than TIGHT_ROOM_BYTES to spare ("tight, may spill"). */
  tight?: true;
  marginBytes: number;
  /** Whether every card's free memory was known ('free') or its total had to stand in ('total', optimistic). */
  basis: 'free' | 'total';
  lines: string[];
  cannotKnow: string[];
}

/** The assumed desktop fallback when free memory was not read (`freeBytes === null && totalBytes !== null`):
 * - 0 when `drivesDisplay === false` (known headless);
 * - 3.0 GiB (`DESKTOP_FALLBACK_BYTES`, main's fallback) otherwise.
 * When `freeBytes` is read, returns 0 so the read figure is used directly. */
export function assumedDesktopFor(card: Pick<FitCard, 'freeBytes' | 'totalBytes' | 'drivesDisplay'>): number {
  if (card.freeBytes !== null || card.totalBytes === null) return 0;
  if (card.drivesDisplay === false) return 0;
  return DESKTOP_FALLBACK_BYTES;
}

/** Usable room on one card after subtracting `marginBytes`, any unread-free desktop fallback and any applicable Windows
 * display reserve. */
export function cardRoomFor(card: Pick<FitCard, 'freeBytes' | 'totalBytes' | 'drivesDisplay' | 'vendor' | 'platform'>, marginBytes: number): number {
  const have = card.freeBytes ?? card.totalBytes;
  if (have === null || !(have > 0)) return 0;
  return Math.max(0, have - marginBytes - assumedDesktopFor(card) - displayReserveFor(card));
}

/** Exact KV cache bytes for `arch` at `contextTokens`, respecting sliding-window layers and parallel slot count (N2).
 * Under llama.cpp unified KV (build 12395 default), full-attention layers share `contextTokens` across slots while
 * sliding-window layers reserve `min(contextTokens, window * slots + SWA_UBATCH_CELLS)` cells. */
export function kvCacheBytesFor(contextTokens: number, arch: FitArch, perElement: number, slots = 1): number {
  const ctx = Math.max(0, Math.floor(contextTokens));
  if (ctx === 0) return 0;
  const sw = arch.sliding;
  if (sw && sw.window > 0 && sw.slidingLayers > 0) {
    const nSlots = Math.max(1, Math.floor(slots));
    const fullBytes = sw.fullLayers > 0
      ? ctx * sw.fullLayers * sw.fullKvHeads * (sw.fullKeyLength + sw.fullValueLength) * perElement
      : 0;
    const swaCells = Math.min(ctx, sw.window * nSlots + SWA_UBATCH_CELLS);
    const swaBytes = swaCells * sw.slidingLayers * sw.slidingKvHeads * (sw.slidingKeyLength + sw.slidingValueLength) * perElement;
    return fullBytes + swaBytes;
  }
  return ctx * arch.layers * arch.kvHeads * (arch.keyLength + arch.valueLength) * perElement;
}

/** The fit cards of a profile: every adapter, integrated ones and display ownership marked. */
export function fitCards(profile: Pick<HardwareProfile, 'gpus'> & { platform?: string }): FitCard[] {
  return profile.gpus.map(g => ({
    id: g.id, name: g.name, vendor: g.vendor,
    totalBytes: g.dedicatedTotalBytes.value, freeBytes: g.dedicatedFreeBytes.value, integrated: g.integrated.value,
    ...(g.drivesDisplay ? { drivesDisplay: g.drivesDisplay.value } : {}),
    ...(profile.platform ? { platform: profile.platform } : {}),
  }));
}

/** What no estimate can know before the model is loaded: said with every answer, whatever the verdict. */
export const CANNOT_KNOW: readonly string[] = Object.freeze([
  'Speed: how fast it reads a prompt and writes a reply. Only a run measures it.',
  "The exact overhead: compute buffers and the backend's own allocations vary with the backend, model and batch size. The margin used here is llama.cpp's own default, not a measurement.",
  "Whether the backend lowers the window to make the model fit (llama.cpp's --fit goes down to 4,096 tokens). Read the window it serves back after loading.",
  'Whether Windows spills into shared system memory instead of failing (NVIDIA drivers since 536.40 can), which is much slower.',
  'Whether the backend runs on this card at all, and whether its tool calls come out well-formed for this model.',
]);

/**
 * Is a model likely to fit? weights ≈ file size (or parameters × bits per weight ÷ 8); KV cache = window × layers × KV
 * heads × (key + value length) × bytes per element; a margin per card. It fits on a card when weights + KV + margin ≤
 * that card's free memory (its total when free is unknown, and then the answer says it is optimistic). Integrated
 * graphics are never counted. A split needs every card's margin. Nothing here promises anything: the result is an
 * estimate with its arithmetic, and CANNOT_KNOW travels with it.
 */
export function estimateFit(input: FitInput, cards: readonly FitCard[]): FitAnswer {
  const margin = input.marginBytesPerCard ?? DEFAULT_MARGIN_BYTES, lines: string[] = [], cannotKnow = [...CANNOT_KNOW];
  const answer = (verdict: FitAnswer['verdict'], headline: string, rest: Partial<FitAnswer> = {}): FitAnswer =>
    ({ verdict, headline, placement: null, weightsBytes: null, kvBytes: null, scratchBytes: 0, needBytes: null, marginBytes: margin, basis: 'free', lines, cannotKnow, ...rest });

  // the cards that count: real cards with a known memory figure
  const ctxTokens = Math.max(0, Math.floor(input.contextTokens));
  // the window term goes with the display reserve: counted on the cards that keep it, and only when the KV cache is
  // counted from the header (a context figure measured on a card already holds it)
  const archKnown = !!(input.arch && input.arch.layers > 0 && input.arch.kvHeads > 0 && input.arch.keyLength > 0 && input.arch.valueLength > 0);
  const usable: Array<FitCard & { room: number; basis: 'free' | 'total'; desktopFallback: number; displayReserve: number; scratch: number }> = [];
  for (const c of cards) {
    if (c.integrated === true) { lines.push(`${c.name} is left out: it is the processor's own graphics, and its memory is shared system RAM.`); continue; }
    const have = c.freeBytes ?? c.totalBytes;
    if (have === null || !(have > 0)) { lines.push(`${c.name} is left out: its memory could not be read.`); continue; }
    const basis = c.freeBytes !== null ? 'free' : 'total';
    const desktopFallback = assumedDesktopFor(c);
    const displayReserve = displayReserveFor(c);
    const scratch = archKnown ? windowScratchFor(c, ctxTokens) : 0;
    const room = have - margin - desktopFallback - displayReserve - scratch;
    usable.push({ ...c, basis, room, desktopFallback, displayReserve, scratch });
    const deductions = [
      ...(desktopFallback > 0 ? [`${gib(desktopFallback)} desktop assumption`] : []),
      `${gib(margin)} margin`,
      ...(displayReserve > 0 ? [`${gib(displayReserve)} display reserve`] : []),
      ...(scratch > 0 ? [`${gib(scratch)} for llama.cpp's buffers that grow with the window (${tokens(ctxTokens)} tokens × ${WINDOW_SCRATCH_BYTES_PER_TOKEN.toLocaleString('en-US')} bytes, measured with the reserve)`] : []),
    ];
    lines.push(`${c.name}: ${gib(have)} ${basis === 'free' ? 'free' : 'in total (free not known)'} − ${deductions.join(' − ')} = ${gib(Math.max(0, room))} room.`);
  }
  if (usable.some(c => c.drivesDisplay === true)) {
    lines.push(DISPLAY_CARD_CAUTION);
    cannotKnow.push(DISPLAY_CARD_CAUTION);
  }
  if (usable.some(c => c.displayReserve > 0)) {
    lines.push(WINDOWS_DISPLAY_RESERVE_CAVEAT);
    cannotKnow.push(WINDOWS_DISPLAY_RESERVE_CAVEAT);
  }
  const basis: 'free' | 'total' = usable.some(c => c.basis === 'total') ? 'total' : 'free';
  if (basis === 'total') lines.push('Where free memory was not known the total stands in, so the answer is optimistic: other programs may be using some of it.');

  // weights
  const quant = input.quantization?.trim().toUpperCase() || undefined;
  let weights: number | null = null;
  if (input.fileBytes && input.fileBytes > 0) { weights = input.fileBytes; lines.unshift(`Weights ≈ the file size: ${gib(weights)}${quant ? ` (${quant})` : ''}.`); }
  else if (input.parameters && input.parameters > 0 && quant && QUANT_BITS[quant]) {
    weights = input.parameters * QUANT_BITS[quant] / 8;
    lines.unshift(`Weights ≈ ${(input.parameters / 1e9).toFixed(2)} billion parameters × about ${QUANT_BITS[quant]} bits each (${quant}) ÷ 8 = ${gib(weights)}. No file size was given, so this is rougher.`);
  } else {
    lines.unshift(`The weights' size is unknown: no file size${input.parameters ? `, and the quantisation ${quant ? `"${quant}" is not one this table knows` : 'is not given'}` : ' and no parameter count'}.`);
    return answer('unknown', 'Not enough is known about this model to say whether it fits.', { basis });
  }

  // KV cache
  const kvType = (input.kvCacheType ?? 'f16').toLowerCase(), perElement = KV_BYTES[kvType] ?? 2, ctx = Math.max(0, Math.floor(input.contextTokens));
  const slots = Math.max(1, Math.floor(input.slots ?? DEFAULT_SLOTS));
  let kv: number | null = null;
  const a = input.arch;
  if (a && a.layers > 0 && a.kvHeads > 0 && a.keyLength > 0 && a.valueLength > 0) {
    kv = kvCacheBytesFor(ctx, a, perElement, slots);
    const sw = a.sliding;
    if (sw && sw.window > 0 && sw.slidingLayers > 0) {
      const swaCells = ctx > 0 ? Math.min(ctx, sw.window * slots + SWA_UBATCH_CELLS) : 0;
      const parts: string[] = [];
      if (sw.fullLayers > 0) parts.push(`${tokens(ctx)} tokens × ${sw.fullLayers} full layers × ${sw.fullKvHeads} KV heads × (${sw.fullKeyLength} + ${sw.fullValueLength})`);
      parts.push(`${tokens(swaCells)} cells (${slots > 1 ? `${slots} slots × ` : ''}window ${tokens(sw.window)} + ${SWA_UBATCH_CELLS}) × ${sw.slidingLayers} sliding layers × ${sw.slidingKvHeads} KV heads × (${sw.slidingKeyLength} + ${sw.slidingValueLength})`);
      lines.splice(1, 0, `KV cache = (${parts.join(' + ')}) × ${perElement} bytes (${kvType}) = ${gib(kv)}.`);
    } else {
      lines.splice(1, 0, `KV cache = ${tokens(ctx)} tokens × ${a.layers} layers × ${a.kvHeads} KV heads × (${a.keyLength} + ${a.valueLength}) × ${perElement} bytes (${kvType}) = ${gib(kv)}.`);
    }
  } else if (typeof input.contextBytes === 'number' && Number.isFinite(input.contextBytes) && input.contextBytes >= 0) {
    kv = input.contextBytes;
    lines.splice(1, 0, `The context for ${tokens(ctx)} tokens ≈ ${gib(kv)}${input.contextFrom ? `, ${input.contextFrom}` : ''}.`);
  } else lines.splice(1, 0, `KV cache for ${tokens(ctx)} tokens: unknown. It needs the model's layer count, KV head count and head size (its GGUF header), which were not given.`);

  const need = weights + (kv ?? 0), needText = kv === null ? `${gib(weights)} of weights (plus the context, unknown)` : `${gib(weights)} + ${gib(kv)} = ${gib(need)}`;
  if (!usable.length) return answer('unknown', 'No graphics card with a known amount of memory was found, so there is nothing to fit it on.', { weightsBytes: weights, kvBytes: kv, needBytes: need, basis });
  const byRoom = [...usable].sort((x, y) => y.room - x.room), best = byRoom[0]!;
  const total = usable.reduce((s, c) => s + Math.max(0, c.room), 0);
  // what the model is estimated to take on the card it would go on (the window term counted where that card keeps it)
  const scratchBytes = kv === null ? 0 : best.scratch;
  const rest = { weightsBytes: weights, kvBytes: kv, scratchBytes, needBytes: need + scratchBytes, basis };

  if (need <= best.room) {
    const left = best.room - need;
    lines.push(`Needed: ${needText}. ${best.name} has ${gib(best.room)} room, leaving ${gib(left)}.`);
    if (kv === null) return answer('weights-fit', `The weights fit on ${best.name}, with ${gib(left)} left for the context. Whether ${tokens(ctx)} tokens fit in that is unknown.`, { ...rest, placement: { kind: 'one-card', cards: [best.name] } });
    // tight, may spill (the owner, 2026-11-24): on the reserve case only, an estimate that fits by less than the estimate's
    // measured error on that card is said so, and is never a window the app picks by itself
    if (best.displayReserve > 0 && left < TIGHT_ROOM_BYTES) {
      lines.push(TIGHT_WORDS);
      return answer('fits', `${TIGHT_LABEL}: it fits on ${best.name} by the estimate with only ${gib(left)} to spare.`, { ...rest, tight: true, placement: { kind: 'one-card', cards: [best.name] } });
    }
    return answer('fits', `Likely to fit on ${best.name}, with about ${gib(left)} to spare.`, { ...rest, placement: { kind: 'one-card', cards: [best.name] } });
  }
  if (usable.length > 1 && need <= total) {
    const names = byRoom.filter(c => c.room > 0).map(c => c.name), makes = new Set(byRoom.filter(c => c.room > 0).map(c => c.vendor));
    lines.push(`Needed: ${needText}. No one card has that much room (the most is ${gib(best.room)} on ${best.name}); together they have ${gib(total)}, each keeping its own margin.`);
    if (makes.size > 1) lines.push('A split across cards of different makes needs a backend that drives both in one process: llama.cpp can (its Vulkan build, or Vulkan and CUDA together); the other backends rule it out or do not say.');
    if (kv === null) return answer('weights-fit', `The weights fit only split across ${names.join(' and ')}, with ${gib(total - need)} left for the context. Whether ${tokens(ctx)} tokens fit in that is unknown.`, { ...rest, placement: { kind: 'split', cards: names } });
    return answer('split', `Likely to fit only split across ${names.join(' and ')}, with about ${gib(total - need)} to spare.`, { ...rest, placement: { kind: 'split', cards: names } });
  }
  const availableRoom = Math.max(0, usable.length > 1 ? total : best.room);
  const shortfall = need - availableRoom;
  const atEdge = shortfall > 0 && shortfall <= EDGE_SHORTFALL_BYTES;
  lines.push(`Needed: ${needText}. ${usable.length > 1 ? `The cards together have ${gib(total)} room.` : `${best.name} has ${gib(Math.max(0, best.room))} room.`}`);
  if (atEdge) {
    const shortMib = Math.max(1, Math.round(shortfall / (1024 ** 2)));
    lines.push(`At the edge: short by ${shortMib} MiB (within 0.1 GiB of the line); small changes in desktop memory or buffers decide whether it holds.`);
  }
  if (input.systemFreeBytes && need <= total + input.systemFreeBytes) lines.push(`With some layers kept in system RAM (${gib(input.systemFreeBytes)} available now) llama.cpp could still run it, much more slowly.`);
  const edgeTag = atEdge ? ` (at the edge: short by ${Math.max(1, Math.round(shortfall / (1024 ** 2)))} MiB)` : '';
  return answer('no', `Unlikely to fit in video memory${edgeTag}: it needs about ${gib(need)}${kv === null ? ' before the context' : ''}, and ${usable.length > 1 ? 'the cards together have' : `${best.name} has`} ${gib(availableRoom)} room.`, rest);
}
