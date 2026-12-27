import type { CatalogVendor, EngineRoute, FlashAttention } from './local-catalog.js';
import { DEFAULT_MARGIN_BYTES, MEASURED_HOLD_TOLERANCE_BYTES, gib } from './local-hardware.js';

/**
 * Measured estimator calibration runs (2026-11-24; docs/research/measurements/estimator-calibration-2026-11/runs.jsonl,
 * analyzed in analysis-2026-11-24.md and model-intelligence-estimator-calibration-results-2026-11.md), plus the live
 * default-slots (N2) Gemma 4 26B A4B run on the R9700.
 *
 * Pure data + strict matcher + shared verdict helper used across all estimator consumers (M1, M4, M5, L9, L11, L14-L16):
 * - Unified free-memory unit (M1): every run's `freeBytesAtRun` is expressed in the exact counter the app reads in
 *   server/local/hardware.ts (`nvidia-smi` `memory.free` = `total - driverReserved - used` for NVIDIA cards, with
 *   `NVIDIA_DRIVER_RESERVED_MIB = 331` measured on driver 621.24; DirectX total less GPU adapter counter dedicated usage
 *   for AMD cards).
 * - Strict matching: a run ONLY matches when file size AND 64-hex SHA-256, card PCI vendor + deviceId, backend, KV cache
 *   type, flash attention (L14: `'auto'` or unset NEVER counts as `'on'`), micro-batch size, and (for sliding-window OR
 *   hybrid-recurrent models, M5) slot count match. `loadMode` and `build` are matched when supplied; when omitted, the
 *   unmatched axes travel in the match result and are stated plainly in the words shown (L15).
 * - Holds win when `currentFree >= freeBytesAtRun - 0.1 GiB`. When a winning hold leaves under 1.0 GiB to spare
 *   (`currentFree - vramBytes < DEFAULT_MARGIN_BYTES`), the words say so plainly (L11).
 * - Spills block until `currentFree >= freeBytesAtRun + sharedDeltaBytes` (L9: a spill keeps blocking until free memory
 *   clears the run's measured shared-memory overflow, not merely 1 byte above `freeBytesAtRun`).
 * - Omitted from runs.jsonl: skipped runs, C-qwen36-35b-a3b-128k (halted on host RAM under mmap), and
 *   C2-qwen36-35b-a3b-256k (literal shared-memory flag under -lm none; non-spill inferred; catalog already covers R9700 262K).
 */

export type CalibrationLoadMode = 'default' | 'none';

export interface CalibrationRun {
  id: string;
  file: { name: string; bytes: number; sha256: string };
  card: { vendor: CatalogVendor; deviceId: string; name: string };
  backend: 'vulkan';
  build: string;
  loadMode: CalibrationLoadMode;
  window: number;
  kvCacheType: 'f16' | 'q8_0';
  flashAttention: FlashAttention;
  ubatch: number;
  slots: number;
  spilled: boolean;
  /** Steady-state model dedicated VRAM in GiB (after load). */
  vramGiB: number;
  /** Exact free bytes on the card just before the run started, in the app's own `dedicatedFreeBytes` counter (M1). */
  freeBytesAtRun: number;
  /** Measured card shared-memory growth in bytes on a spilled run (L9; spill blocks while currentFree < freeBytesAtRun + sharedDeltaBytes). */
  sharedDeltaBytes?: number;
  decodeTokPerSec?: number;
}

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
const tokens = (n: number) => n.toLocaleString('en-US');

/**
 * NVIDIA driver 621.24 memory.reserved (331 MiB = 0.323 GiB) on RTX 4080 SUPER (16,376 MiB total; environment.json).
 * Read after the A3 runs on the same driver (621.24), not recorded during the runs themselves (`scripts/measure-estimator.mts`
 * now records `memory.reserved` and `memory.free` going forward; P1). `nvidia-smi` reports
 * `memory.free = total - reserved - used` (`server/local/hardware.ts:402,423`), whereas `runs.jsonl` recorded
 * `nvidiaTotalMiB` and `nvidiaUsedMiB`. Subtracting `NVIDIA_DRIVER_RESERVED_MIB` puts every NVIDIA calibration record in
 * the exact counter the app reads live (M1).
 */
export const NVIDIA_DRIVER_RESERVED_MIB = 331;
const RTX4080_TOTAL_MIB = 16376;
const nvFree = (usedMiB: number) => (RTX4080_TOTAL_MIB - NVIDIA_DRIVER_RESERVED_MIB - usedMiB) * MIB;

const BUILD = 'llama.cpp build 12395 (winget, Vulkan)';
const RTX4080 = { vendor: 'nvidia' as const, deviceId: '2702', name: 'NVIDIA GeForce RTX 4080 SUPER' };
const R9700 = { vendor: 'amd' as const, deviceId: '7551', name: 'AMD Radeon AI PRO R9700' };

const F_Q35_4B = { name: 'Qwen3.5-4B-Q4_K_M.gguf', bytes: 2740937888, sha256: '00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4' };
const F_Q35_9B = { name: 'Qwen3.5-9B-Q4_K_M.gguf', bytes: 5680522464, sha256: '03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8' };
const F_LLAMA8B = { name: 'Llama-3.1-8B-Instruct-Q4_K_M.gguf', bytes: 4920739200, sha256: 'b3bdbf23b47d7e6bb791c99b206deb169cd5a96362a9e3399028df2faacdc506' };
const F_Q36_35B = { name: 'Qwen3.6-35B-A3B-UD-Q5_K_M.gguf', bytes: 26456194016, sha256: 'c13ce26253ea334df472bd8fbd2d6da66d8a41195c17f6fcbf44c4d20ece0932' };
const F_GEMMA4 = { name: 'gemma-4-26B-A4B-it-UD-Q5_K_M.gguf', bytes: 21150365408, sha256: '769d386a69d43782321c1bad04d41d29a2e84b2c06e6a277cd99fd6265ec0e80' };

const R9700_EMPTY = 33576218624; // 31.270 GiB
const R9700_A2A = 12481998848; // 11.625 GiB (occupied to match 4080 free pool)
const R9700_A2B = 17022472192; // 15.853 GiB (occupied, mid pool)

const run = (
  id: string,
  file: CalibrationRun['file'],
  card: CalibrationRun['card'],
  window: number,
  vramGiB: number,
  freeBytesAtRun: number,
  opts: Partial<Pick<CalibrationRun, 'loadMode' | 'kvCacheType' | 'flashAttention' | 'ubatch' | 'slots' | 'spilled' | 'sharedDeltaBytes' | 'decodeTokPerSec'>> = {},
): CalibrationRun => ({
  id, file, card, backend: 'vulkan', build: BUILD,
  loadMode: opts.loadMode ?? 'default',
  window,
  kvCacheType: opts.kvCacheType ?? 'f16',
  flashAttention: opts.flashAttention ?? 'on',
  ubatch: opts.ubatch ?? 512,
  slots: opts.slots ?? 1,
  spilled: opts.spilled ?? false,
  vramGiB, freeBytesAtRun,
  ...(opts.sharedDeltaBytes !== undefined ? { sharedDeltaBytes: opts.sharedDeltaBytes } : {}),
  ...(opts.decodeTokPerSec !== undefined ? { decodeTokPerSec: opts.decodeTokPerSec } : {}),
});

/** Every unambiguous measured calibration run from 2026-11-24 (runs.jsonl + N2 default-slot verification). */
export const CALIBRATION_RUNS: readonly CalibrationRun[] = Object.freeze([
  // Session A3: RTX 4080 SUPER driving 3 displays (4.41–4.64 GiB idle desktop; free in nvidia-smi memory.free units, -331 MiB reserved)
  run('A3-q35-4b-32k', F_Q35_4B, RTX4080, 32768, 3.94, nvFree(4515), { decodeTokPerSec: 98.9 }),
  run('A3-q35-4b-64k', F_Q35_4B, RTX4080, 65536, 4.94, nvFree(4493), { decodeTokPerSec: 99.9 }),
  run('A3-q35-4b-128k', F_Q35_4B, RTX4080, 131072, 6.83, nvFree(4754), { decodeTokPerSec: 75.7 }),
  run('A3-q35-4b-192k', F_Q35_4B, RTX4080, 196608, 7.53, nvFree(4623), { spilled: true, sharedDeltaBytes: 1830 * MIB, decodeTokPerSec: 42.3 }),
  run('A3-q35-9b-32k', F_Q35_9B, RTX4080, 32768, 6.32, nvFree(4673), { decodeTokPerSec: 62.6 }),
  run('A3-q35-9b-64k', F_Q35_9B, RTX4080, 65536, 7.36, nvFree(4542), { decodeTokPerSec: 62.8 }),
  run('A3-q35-9b-128k', F_Q35_9B, RTX4080, 131072, 8.45, nvFree(4531), { spilled: true, sharedDeltaBytes: 1269 * MIB, decodeTokPerSec: 39.8 }),
  run('A3-llama31-8b-32k', F_LLAMA8B, RTX4080, 32768, 8.95, nvFree(4512), { decodeTokPerSec: 63.2 }),
  run('A3-llama31-8b-64k', F_LLAMA8B, RTX4080, 65536, 8.59, nvFree(4530), { spilled: true, sharedDeltaBytes: 4211 * MIB }),

  // Session A3c: the same card driving one 3440x1440 display, no Wallpaper Engine (2.72 to 3.12 GiB desktop). A3c-q35-4b-192k
  // and A3c-q35-9b-128k carry the runner's literal spill flag (shared memory up 291 and 281 MiB, the ordinary share a server
  // takes at that window) but held: their dedicated memory rose to the models' full size (calibration results, "RTX 4080
  // SUPER repeated with a lighter desktop").
  run('A3c-q35-4b-32k', F_Q35_4B, RTX4080, 32768, 3.90, nvFree(2813), { decodeTokPerSec: 110.9 }),
  run('A3c-q35-4b-64k', F_Q35_4B, RTX4080, 65536, 4.92, nvFree(2821), { decodeTokPerSec: 108.6 }),
  run('A3c-q35-4b-128k', F_Q35_4B, RTX4080, 131072, 6.98, nvFree(2809), { decodeTokPerSec: 114.5 }),
  run('A3c-q35-4b-192k', F_Q35_4B, RTX4080, 196608, 9.05, nvFree(2808), { decodeTokPerSec: 115.1 }),
  run('A3c-q35-9b-32k', F_Q35_9B, RTX4080, 32768, 6.69, nvFree(2808), { decodeTokPerSec: 69.1 }),
  run('A3c-q35-9b-64k', F_Q35_9B, RTX4080, 65536, 7.38, nvFree(3067), { decodeTokPerSec: 77.9 }),
  run('A3c-q35-9b-128k', F_Q35_9B, RTX4080, 131072, 9.34, nvFree(3179), { decodeTokPerSec: 73.7 }),
  run('A3c-llama31-8b-32k', F_LLAMA8B, RTX4080, 32768, 8.95, nvFree(3187), { decodeTokPerSec: 99.1 }),
  run('A3c-llama31-8b-64k', F_LLAMA8B, RTX4080, 65536, 8.46, nvFree(3020), { spilled: true, sharedDeltaBytes: 4162 * MIB }),

  // Session A3d: windows between A3c's last on-card run and a full card, same one-monitor desktop
  run('A3d-q35-4b-224k', F_Q35_4B, RTX4080, 229376, 9.34, nvFree(3076), { spilled: true, sharedDeltaBytes: 1257 * MIB, decodeTokPerSec: 90.1 }),
  run('A3d-q35-4b-256k', F_Q35_4B, RTX4080, 262144, 9.23, nvFree(2935), { spilled: true, sharedDeltaBytes: 2456 * MIB, decodeTokPerSec: 115.4 }),
  run('A3d-q35-9b-160k', F_Q35_9B, RTX4080, 163840, 10.04, nvFree(2774), { spilled: true, sharedDeltaBytes: 1245 * MIB, decodeTokPerSec: 75.6 }),
  run('A3d-q35-9b-192k', F_Q35_9B, RTX4080, 196608, 11.33, nvFree(2842), { spilled: true, sharedDeltaBytes: 1118 * MIB, decodeTokPerSec: 73.9 }),
  run('A3d-llama31-8b-40k', F_LLAMA8B, RTX4080, 40960, 9.79, nvFree(2897), { decodeTokPerSec: 98.6 }),
  run('A3d-llama31-8b-48k', F_LLAMA8B, RTX4080, 49152, 10.40, nvFree(3004), { spilled: true, sharedDeltaBytes: 1044 * MIB, decodeTokPerSec: 78.8 }),

  // Sessions A1 + A1b: R9700 empty (headless, 31.27 GiB free)
  run('A1-qwen35-4b-32k', F_Q35_4B, R9700, 32768, 3.84, R9700_EMPTY, { decodeTokPerSec: 135 }),
  run('A1-qwen35-4b-64k', F_Q35_4B, R9700, 65536, 4.87, R9700_EMPTY, { decodeTokPerSec: 135.1 }),
  run('A1-qwen35-4b-128k', F_Q35_4B, R9700, 131072, 6.94, R9700_EMPTY, { decodeTokPerSec: 135.9 }),
  run('A1-qwen35-4b-192k', F_Q35_4B, R9700, 196608, 9.0, R9700_EMPTY, { decodeTokPerSec: 135.1 }),
  run('A1b-qwen35-4b-256k', F_Q35_4B, R9700, 262144, 11.07, R9700_EMPTY, { decodeTokPerSec: 136.2 }),
  run('A1-qwen35-9b-32k', F_Q35_9B, R9700, 32768, 6.07, R9700_EMPTY, { decodeTokPerSec: 57.4 }),
  run('A1-qwen35-9b-64k', F_Q35_9B, R9700, 65536, 7.1, R9700_EMPTY, { decodeTokPerSec: 86.8 }),
  run('A1-qwen35-9b-128k', F_Q35_9B, R9700, 131072, 9.17, R9700_EMPTY, { decodeTokPerSec: 87.1 }),
  run('A1-llama31-8b-32k', F_LLAMA8B, R9700, 32768, 8.58, R9700_EMPTY, { decodeTokPerSec: 89.2 }),
  run('A1-llama31-8b-64k', F_LLAMA8B, R9700, 65536, 12.62, R9700_EMPTY, { decodeTokPerSec: 89.4 }),
  run('A1-llama31-8b-128k', F_LLAMA8B, R9700, 131072, 20.7, R9700_EMPTY, { decodeTokPerSec: 89.5 }),

  // Session A2a: R9700 occupied (11.625 GiB free)
  run('A2a-qwen35-4b-32k', F_Q35_4B, R9700, 32768, 3.84, R9700_A2A, { decodeTokPerSec: 139 }),
  run('A2a-qwen35-4b-64k', F_Q35_4B, R9700, 65536, 4.87, R9700_A2A, { decodeTokPerSec: 138.8 }),
  run('A2a-qwen35-4b-128k', F_Q35_4B, R9700, 131072, 6.94, R9700_A2A, { decodeTokPerSec: 138.4 }),
  run('A2a-qwen35-4b-192k', F_Q35_4B, R9700, 196608, 9.0, R9700_A2A, { decodeTokPerSec: 136.8 }),
  run('A2a-qwen35-4b-256k', F_Q35_4B, R9700, 262144, 11.07, R9700_A2A, { decodeTokPerSec: 138.4 }),
  run('A2a-qwen35-9b-32k', F_Q35_9B, R9700, 32768, 6.07, R9700_A2A, { decodeTokPerSec: 87.8 }),
  run('A2a-qwen35-9b-64k', F_Q35_9B, R9700, 65536, 7.1, R9700_A2A, { decodeTokPerSec: 87.9 }),
  run('A2a-qwen35-9b-128k', F_Q35_9B, R9700, 131072, 9.17, R9700_A2A, { decodeTokPerSec: 88.2 }),
  run('A2a-llama31-8b-32k', F_LLAMA8B, R9700, 32768, 8.58, R9700_A2A, { decodeTokPerSec: 91.1 }),
  run('A2a-llama31-8b-64k', F_LLAMA8B, R9700, 65536, 9.66, R9700_A2A, { spilled: true, sharedDeltaBytes: 3130 * MIB, decodeTokPerSec: 57.6 }),

  // Session A2b: R9700 occupied (15.853 GiB free)
  run('A2b-qwen35-4b-32k', F_Q35_4B, R9700, 32768, 3.84, R9700_A2B, { decodeTokPerSec: 137.3 }),
  run('A2b-qwen35-4b-64k', F_Q35_4B, R9700, 65536, 4.87, R9700_A2B, { decodeTokPerSec: 136.9 }),
  run('A2b-qwen35-4b-128k', F_Q35_4B, R9700, 131072, 6.94, R9700_A2B, { decodeTokPerSec: 136.9 }),
  run('A2b-qwen35-4b-192k', F_Q35_4B, R9700, 196608, 9.0, R9700_A2B, { decodeTokPerSec: 137.6 }),
  run('A2b-qwen35-4b-256k', F_Q35_4B, R9700, 262144, 11.07, R9700_A2B, { decodeTokPerSec: 137.4 }),
  run('A2b-qwen35-9b-32k', F_Q35_9B, R9700, 32768, 6.07, R9700_A2B, { decodeTokPerSec: 87.8 }),
  run('A2b-qwen35-9b-64k', F_Q35_9B, R9700, 65536, 7.1, R9700_A2B, { decodeTokPerSec: 87.9 }),
  run('A2b-qwen35-9b-128k', F_Q35_9B, R9700, 131072, 9.17, R9700_A2B, { decodeTokPerSec: 87.8 }),
  run('A2b-llama31-8b-32k', F_LLAMA8B, R9700, 32768, 8.58, R9700_A2B, { decodeTokPerSec: 90.1 }),
  run('A2b-llama31-8b-64k', F_LLAMA8B, R9700, 65536, 12.62, R9700_A2B, { decodeTokPerSec: 91 }),

  // Session C: R9700 hybrid & q8_0
  run('C-qwen35-4b-4k', F_Q35_4B, R9700, 4096, 2.93, R9700_EMPTY, { decodeTokPerSec: 148.4 }),
  run('C-qwen35-4b-q8-128k-q8_0', F_Q35_4B, R9700, 131072, 5.1, R9700_EMPTY, { kvCacheType: 'q8_0', decodeTokPerSec: 141.1 }),
  run('C-qwen35-9b-4k', F_Q35_9B, R9700, 4096, 5.17, R9700_EMPTY, { decodeTokPerSec: 92.2 }),
  run('C-qwen35-9b-256k', F_Q35_9B, R9700, 262144, 13.3, R9700_EMPTY, { decodeTokPerSec: 87.6 }),
  run('C-qwen35-9b-q8-128k-q8_0', F_Q35_9B, R9700, 131072, 7.33, R9700_EMPTY, { kvCacheType: 'q8_0', decodeTokPerSec: 89.5 }),
  run('C-qwen36-35b-a3b-4k', F_Q36_35B, R9700, 4096, 24.51, R9700_EMPTY, { decodeTokPerSec: 127 }),
  run('C-qwen36-35b-a3b-32k', F_Q36_35B, R9700, 32768, 25.09, R9700_EMPTY, { decodeTokPerSec: 121.5 }),
  run('C-qwen36-35b-a3b-64k', F_Q36_35B, R9700, 65536, 25.75, R9700_EMPTY, { decodeTokPerSec: 119.9 }),

  // Session B: R9700 dense flags (q8_0, fa off, ub 512 / 2048)
  run('B-llama31-8b-4k', F_LLAMA8B, R9700, 4096, 5.05, R9700_EMPTY, { decodeTokPerSec: 106.3 }),
  run('B-llama31-8b-q8-4k-q8_0', F_LLAMA8B, R9700, 4096, 4.82, R9700_EMPTY, { kvCacheType: 'q8_0', decodeTokPerSec: 104.8 }),
  run('B-llama31-8b-q8-32k-q8_0', F_LLAMA8B, R9700, 32768, 6.75, R9700_EMPTY, { kvCacheType: 'q8_0', decodeTokPerSec: 94.2 }),
  run('B-llama31-8b-q8-64k-q8_0', F_LLAMA8B, R9700, 65536, 8.91, R9700_EMPTY, { kvCacheType: 'q8_0', decodeTokPerSec: 94 }),
  run('B-llama31-8b-q8-128k-q8_0', F_LLAMA8B, R9700, 131072, 13.23, R9700_EMPTY, { kvCacheType: 'q8_0', decodeTokPerSec: 94.1 }),
  run('B-llama31-8b-fa-32k-fa-off', F_LLAMA8B, R9700, 32768, 12.65, R9700_EMPTY, { flashAttention: 'off', decodeTokPerSec: 74.1 }),
  run('B-llama31-8b-fa-64k-fa-off', F_LLAMA8B, R9700, 65536, 13.17, R9700_EMPTY, { flashAttention: 'off', decodeTokPerSec: 73.1 }),
  run('B-llama31-8b-ub-128k-ub512', F_LLAMA8B, R9700, 131072, 20.7, R9700_EMPTY, { ubatch: 512, decodeTokPerSec: 89.4 }),
  run('B-llama31-8b-ub-128k-ub2048', F_LLAMA8B, R9700, 131072, 21.46, R9700_EMPTY, { ubatch: 2048, decodeTokPerSec: 88.9 }),

  // Session C2: R9700 large MoE (-lm none)
  run('C2-qwen36-35b-a3b-4k', F_Q36_35B, R9700, 4096, 24.51, R9700_EMPTY, { loadMode: 'none', decodeTokPerSec: 126.3 }),
  run('C2-qwen36-35b-a3b-32k', F_Q36_35B, R9700, 32768, 25.09, R9700_EMPTY, { loadMode: 'none', decodeTokPerSec: 119.8 }),
  run('C2-qwen36-35b-a3b-64k', F_Q36_35B, R9700, 65536, 25.75, R9700_EMPTY, { loadMode: 'none', decodeTokPerSec: 120.7 }),
  run('C2-qwen36-35b-a3b-128k', F_Q36_35B, R9700, 131072, 27.06, R9700_EMPTY, { loadMode: 'none', decodeTokPerSec: 118.9 }),
  run('C2-qwen36-35b-a3b-q8-128k-q8_0', F_Q36_35B, R9700, 131072, 25.91, R9700_EMPTY, { loadMode: 'none', kvCacheType: 'q8_0', decodeTokPerSec: 118.8 }),
  run('C2-gemma4-26b-a4b-4k', F_GEMMA4, R9700, 4096, 20.34, R9700_EMPTY, { loadMode: 'none', decodeTokPerSec: 105 }),
  run('C2-gemma4-26b-a4b-32k', F_GEMMA4, R9700, 32768, 20.91, R9700_EMPTY, { loadMode: 'none', decodeTokPerSec: 99.6 }),
  run('C2-gemma4-26b-a4b-64k', F_GEMMA4, R9700, 65536, 21.57, R9700_EMPTY, { loadMode: 'none', decodeTokPerSec: 100.7 }),
  run('C2-gemma4-26b-a4b-128k', F_GEMMA4, R9700, 131072, 22.89, R9700_EMPTY, { loadMode: 'none', decodeTokPerSec: 101.6 }),
  run('C2-gemma4-26b-a4b-256k', F_GEMMA4, R9700, 262144, 25.52, R9700_EMPTY, { loadMode: 'none', decodeTokPerSec: 101.6 }),
  run('C2-gemma4-26b-a4b-q8-128k-q8_0', F_GEMMA4, R9700, 131072, 21.63, R9700_EMPTY, { loadMode: 'none', kvCacheType: 'q8_0', decodeTokPerSec: 98.4 }),

  // N2 verification run (2026-11-24): Gemma 4 26B A4B on R9700 with default auto slots (n_parallel = 4, kv_unified = true, flash_attn = auto, -lm none)
  // Measured: 2560 MiB non-SWA + 900 MiB SWA (4,608 cells = 1024 * 4 + 512) + 231.52 MiB compute; R9700 dedicated delta 23.42 GiB
  run('N2-gemma4-26b-a4b-128k-np4', F_GEMMA4, R9700, 131072, 23.42, R9700_EMPTY, { loadMode: 'none', flashAttention: 'auto', slots: 4 }),
]);

/**
 * Single decision for flash attention shared across every plan, estimate, prefill, and launch path (P3):
 * - When the build's `--help` WAS read and lists `--flash-attn` values (`capabilities.flashAttention === true`):
 *   use `catalogFa ?? 'on'` and emit `--flash-attn <value>` at launch.
 * - When the build's `--help` WAS read and does NOT list `--flash-attn` values (`capabilities.flashAttention === false`):
 *   never set `--flash-attn` (`value: undefined, emit: false`) and explain why — even if a catalog profile named one.
 * - When the build's `--help` is UNREAD (`capabilities == null`):
 *   if a catalog profile explicitly named `catalogFa`, keep it for that profile; otherwise leave flash attention unset
 *   (`value: undefined, emit: false`) so the plan matches what the build will do (`auto`) without claiming `-fa on` holds,
 *   and say plainly that the build's help has not been read yet.
 */
export interface FlashAttentionPlan {
  value: FlashAttention | undefined;
  emit: boolean;
  note?: string;
}

export function planFlashAttention(opts: {
  catalogFa?: FlashAttention;
  capabilities?: { flashAttention: boolean } | null;
} = {}): FlashAttentionPlan {
  const { catalogFa, capabilities } = opts;
  if (capabilities) {
    if (!capabilities.flashAttention) {
      return {
        value: undefined,
        emit: false,
        note: 'This llama.cpp build does not list --flash-attn values (on, off, auto), so flash attention is left to the build and -fa on calibration holds are not used.',
      };
    }
    return { value: catalogFa ?? 'on', emit: true };
  }
  if (catalogFa !== undefined) {
    return { value: catalogFa, emit: true };
  }
  return {
    value: undefined,
    emit: false,
    note: 'The llama.cpp build\'s --help has not been read yet, so flash attention is left to the build (auto) and -fa on calibration holds are not used.',
  };
}

/** True when the architecture keeps per-slot recurrent/SSM state (M5: a 1-slot hold never speaks for >1 slot). */
const RECURRENT_ARCH = /^(qwen35|qwen35moe|qwen3next|mamba|mamba2|rwkv|rwkv6|rwkv7|jamba|bamba|zamba|zamba2|plamo2|granitehybrid|nemotron_h|falcon_h1)$/i;
export function isRecurrentArch(architecture?: string | null, hybridFlag?: boolean | null): boolean {
  if (hybridFlag === true) return true;
  return typeof architecture === 'string' && RECURRENT_ARCH.test(architecture.trim());
}

export interface CalibrationQuery {
  bytes?: number | null;
  sha256?: string | null;
  vendor?: string | null;
  deviceId?: string | null;
  backend?: EngineRoute | string | null;
  kvCacheType?: string | null;
  /** Strict flash attention setting (L14): `'auto'` or unset NEVER matches `'on'` runs (only `'auto'` runs). */
  flashAttention?: FlashAttention | null;
  ubatch?: number | null;
  slots?: number | null;
  /** True when the model has sliding-window layers (SWA cells scale with slots, so -np 1 runs do not speak for >1 slot). */
  hasSliding?: boolean;
  /** True when the model has hybrid/recurrent/SSM layers (M5: per-slot recurrent state scales with slots, so -np 1 holds do not speak for >1 slot). */
  hasRecurrent?: boolean;
  /** Optional load mode filter (`'default'` for mmap, `'none'` for `-lm none`). When omitted, matches both and reports the unmatched axis (L15). */
  loadMode?: CalibrationLoadMode | null;
  /** Optional engine build filter. When omitted, matches any build and reports the unmatched build in the words shown. */
  build?: string | null;
}

export interface CalibrationMatch {
  run: CalibrationRun;
  /** Axes recorded on the run that the caller did not specify and therefore were not matched (L15 + build). */
  unmatched: string[];
}

/**
 * Strictly matched calibration runs for this exact file (size + SHA-256), card (vendor + PCI deviceId), backend,
 * KV type, flash attention (L14: `'auto'`/unset never counts as `'on'`), micro-batch, and (for sliding or recurrent
 * models, M5) slot count. Returns each matched run alongside any unspecified axes (`loadMode`, `build`).
 */
export function matchCalibrationRuns(q: CalibrationQuery, runs: readonly CalibrationRun[] = CALIBRATION_RUNS): CalibrationMatch[] {
  const bytes = q.bytes ?? 0;
  const sha = typeof q.sha256 === 'string' ? q.sha256.trim().toLowerCase() : '';
  const vendor = typeof q.vendor === 'string' ? q.vendor.toLowerCase() : '';
  const deviceId = typeof q.deviceId === 'string' ? q.deviceId.trim().toLowerCase() : '';
  if (!(bytes > 0) || !/^[0-9a-f]{64}$/.test(sha) || !vendor || !deviceId) return [];
  const backend = (q.backend ?? 'vulkan').toLowerCase();
  const kv = (q.kvCacheType ?? 'f16').toLowerCase();
  // L14: flash attention 'auto' or unset NEVER counts as 'on' unless a run actually measured 'auto'.
  const fa: FlashAttention = q.flashAttention ?? 'auto';
  const ub = q.ubatch ?? 512;
  const slots = Math.max(1, Math.floor(q.slots ?? 1));
  const slotSensitive = !!(q.hasSliding || q.hasRecurrent);
  const out: CalibrationMatch[] = [];
  for (const r of runs) {
    if (r.file.bytes !== bytes || r.file.sha256 !== sha) continue;
    if (r.card.vendor !== vendor || r.card.deviceId !== deviceId) continue;
    if (r.backend !== backend) continue;
    if (r.kvCacheType !== kv) continue;
    if (r.flashAttention !== fa) continue;
    if (r.ubatch !== ub) continue;
    if (q.loadMode && r.loadMode !== q.loadMode) continue;
    if (q.build && r.build !== q.build) continue;
    if (slotSensitive) {
      // Sliding-window KV and hybrid recurrent state grow with slot count: a 1-slot hold never speaks for >1 slot,
      // while a spill at fewer or equal slots still applies (M5).
      if (!r.spilled && r.slots < slots) continue;
      if (r.spilled && r.slots > slots) continue;
    }
    const unmatched: string[] = [];
    if (!q.loadMode) {
      unmatched.push(r.loadMode === 'none' ? 'load mode (-lm none; default launch uses mmap)' : 'load mode (default mmap)');
    }
    if (!q.build) {
      unmatched.push(`engine build (${r.build})`);
    }
    out.push({ run: r, unmatched });
  }
  return out;
}

/** Convenience wrapper returning only the matched runs. */
export function calibrationRunsFor(q: CalibrationQuery, runs: readonly CalibrationRun[] = CALIBRATION_RUNS): CalibrationRun[] {
  return matchCalibrationRuns(q, runs).map((m) => m.run);
}

/**
 * Whether a measured spill at `freeBytesAtRun` (with optional `sharedDeltaBytes`) still applies at `currentFreeBytes` (L9):
 * - Legacy catalog spills with no `freeBytesAtRun` (`null`) still apply unconditionally.
 * - Spills with `sharedDeltaBytes > 0` keep blocking while `currentFreeBytes < freeBytesAtRun + sharedDeltaBytes`
 *   (stopping only once `currentFreeBytes >= freeBytesAtRun + sharedDeltaBytes`).
 * - Spills with no `sharedDeltaBytes` block while `currentFreeBytes <= freeBytesAtRun`.
 */
export function spillAppliesAt(currentFreeBytes: number | null, freeBytesAtRun: number | null, sharedDeltaBytes?: number): boolean {
  if (freeBytesAtRun === null) return true;
  if (currentFreeBytes === null) return false;
  if (sharedDeltaBytes !== undefined && sharedDeltaBytes > 0) return currentFreeBytes < freeBytesAtRun + sharedDeltaBytes;
  return currentFreeBytes <= freeBytesAtRun;
}

export type CalibrationVerdict =
  | { kind: 'none' }
  | {
    kind: 'spill';
    run: CalibrationRun;
    unmatched: string[];
    headline: string;
    line: string;
  }
  | {
    kind: 'hold';
    run: CalibrationRun;
    unmatched: string[];
    vramBytes: number;
    spareBytes: number;
    tight: boolean;
    headline: string;
    line: string;
  };

/** Format accurate free-memory comparison words for a winning hold (L16) and tight-margin warning when < 1.0 GiB spare (L11). */
export function formatHoldWords(opts: {
  cardName: string;
  window: number;
  label: string;
  freeBytesAtRun: number;
  currentFreeBytes: number;
  vramGiB: number;
  flashAttention?: FlashAttention;
  unmatched?: readonly string[];
}): { headline: string; line: string; vramBytes: number; spareBytes: number; tight: boolean } {
  const vramBytes = Math.round(opts.vramGiB * GIB);
  const spareBytes = opts.currentFreeBytes - vramBytes;
  const tight = spareBytes < DEFAULT_MARGIN_BYTES;
  const spareText = `${Math.max(0, spareBytes / GIB).toFixed(2)} GiB`;
  const freeComparison = opts.currentFreeBytes < opts.freeBytesAtRun
    ? `${gib(opts.currentFreeBytes)} free now is within 0.1 GiB of the ${gib(opts.freeBytesAtRun)} free at that run`
    : `${gib(opts.currentFreeBytes)} free now is at least the ${gib(opts.freeBytesAtRun)} free when measured`;
  const faClause = opts.flashAttention === 'on' ? ' with --flash-attn on' : opts.flashAttention === 'off' ? ' with --flash-attn off' : '';
  const tightHead = tight ? `, measured with ${spareText} to spare (under the usual 1.0 GiB margin)` : '';
  const tightNote = tight ? ` Measured with ${spareText} to spare (under the usual 1.0 GiB margin).` : '';
  const unmatchedNote = opts.unmatched?.length ? ` Not matched: ${opts.unmatched.join('; ')}.` : '';
  const headline = `Measured to fit on ${opts.cardName} at ${tokens(opts.window)} tokens${faClause}${tightHead} (held at ${gib(opts.freeBytesAtRun)} free; ${gib(opts.currentFreeBytes)} free now).`;
  const line = `Measured hold on ${opts.cardName} (${opts.label}${faClause}): held at ${tokens(opts.window)} tokens with ${gib(opts.freeBytesAtRun)} free (${opts.vramGiB} GiB); ${freeComparison}.${tightNote}${unmatchedNote}`;
  return { headline, line, vramBytes, spareBytes, tight };
}

/**
 * Shared single-card calibration verdict used across all six estimator consumers (M4):
 * applies conditioned spills (L9) and same-card measured holds (M1, L11, L14-L16) identically everywhere.
 */
export function calibrationVerdictFor(opts: {
  query: CalibrationQuery;
  window: number;
  currentFreeBytes: number | null;
  cardName: string;
  runs?: readonly CalibrationRun[];
}): CalibrationVerdict {
  const { query, window, currentFreeBytes, cardName, runs = CALIBRATION_RUNS } = opts;
  if (currentFreeBytes === null) return { kind: 'none' };
  const matched = matchCalibrationRuns(query, runs);
  if (!matched.length) return { kind: 'none' };

  // 1. Conditioned spill at <= window (L9: keeps blocking until currentFree >= freeBytesAtRun + sharedDeltaBytes), unless
  // the same file held on this card at this window or a longer one with no more free memory than there is now (within the
  // hold tolerance): a hold measured at that free memory answers for it (A3c-q35-4b-192k held at 12.93 GiB free where
  // A3-q35-4b-192k's spill would otherwise block until 12.94 GiB).
  const heldHereAtOrAbove = matched.some((m) => !m.run.spilled && m.run.window >= window && currentFreeBytes >= m.run.freeBytesAtRun - MEASURED_HOLD_TOLERANCE_BYTES);
  const spillMatch = heldHereAtOrAbove ? undefined : matched
    .filter((m) => m.run.spilled && window >= m.run.window && spillAppliesAt(currentFreeBytes, m.run.freeBytesAtRun, m.run.sharedDeltaBytes))
    .sort((a, b) => a.run.window - b.run.window)[0];
  if (spillMatch) {
    const r = spillMatch.run;
    const speed = r.decodeTokPerSec !== undefined ? ` and ran at about ${Math.round(r.decodeTokPerSec)} tokens a second` : '';
    const clearAt = r.sharedDeltaBytes ? ` (spilled +${gib(r.sharedDeltaBytes)} to shared memory; blocks until at least ${gib(r.freeBytesAtRun + r.sharedDeltaBytes)} free)` : '';
    const unmatchedNote = spillMatch.unmatched.length ? ` Not matched: ${spillMatch.unmatched.join('; ')}.` : '';
    const headline = `Does not fit: measured on ${cardName} at ${tokens(r.window)} tokens, it went over the card's memory${speed}.`;
    const line = `A run at ${tokens(r.window)} tokens on this very card (${r.id}, ${r.build}) went over its memory${clearAt}, so ${window > r.window ? 'this longer window does' : 'this window does'} not fit here.${unmatchedNote}`;
    return { kind: 'spill', run: r, unmatched: spillMatch.unmatched, headline, line };
  }

  // 2. Same-card measured hold at === window (L16: prefer highest-free run <= currentFree, else lowest-free within 0.1 GiB)
  const eligible = matched.filter((m) => !m.run.spilled && m.run.window === window && currentFreeBytes >= m.run.freeBytesAtRun - MEASURED_HOLD_TOLERANCE_BYTES);
  if (!eligible.length) return { kind: 'none' };
  const atOrBelow = eligible.filter((m) => m.run.freeBytesAtRun <= currentFreeBytes).sort((a, b) => b.run.freeBytesAtRun - a.run.freeBytesAtRun);
  const chosen = atOrBelow[0] ?? eligible.sort((a, b) => a.run.freeBytesAtRun - b.run.freeBytesAtRun)[0]!;
  const words = formatHoldWords({
    cardName,
    window,
    label: `${chosen.run.id} (${chosen.run.build})`,
    freeBytesAtRun: chosen.run.freeBytesAtRun,
    currentFreeBytes,
    vramGiB: chosen.run.vramGiB,
    flashAttention: chosen.run.flashAttention,
    unmatched: chosen.unmatched,
  });
  return { kind: 'hold', run: chosen.run, unmatched: chosen.unmatched, ...words };
}
