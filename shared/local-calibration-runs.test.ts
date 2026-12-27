import { describe, expect, it } from 'vitest';
import {
  CALIBRATION_RUNS,
  NVIDIA_DRIVER_RESERVED_MIB,
  calibrationRunsFor,
  calibrationVerdictFor,
  isRecurrentArch,
  matchCalibrationRuns,
  planFlashAttention,
  spillAppliesAt,
} from './local-calibration-runs.js';

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

const LLAMA8B = { bytes: 4920739200, sha256: 'b3bdbf23b47d7e6bb791c99b206deb169cd5a96362a9e3399028df2faacdc506' };
const Q35_4B = { bytes: 2740937888, sha256: '00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4' };
const GEMMA4 = { bytes: 21150365408, sha256: '769d386a69d43782321c1bad04d41d29a2e84b2c06e6a277cd99fd6265ec0e80' };
const BUILD = 'llama.cpp build 12395 (winget, Vulkan)';

describe('Calibration runs matcher & verdict (M1, M5, L9, L11, L14-L16)', () => {
  it('M1: NVIDIA freeBytesAtRun uses nvidia-smi memory.free (total - 331 MiB reserved - used), matching the app live counter', () => {
    expect(NVIDIA_DRIVER_RESERVED_MIB).toBe(331);
    const a3Llama = CALIBRATION_RUNS.find((r) => r.id === 'A3-llama31-8b-32k')!;
    // 16,376 - 331 - 4,512 = 11,533 MiB = 11.2627 GiB
    expect(a3Llama.freeBytesAtRun).toBe((16376 - 331 - 4512) * MIB);
    const v = calibrationVerdictFor({
      query: { ...LLAMA8B, vendor: 'nvidia', deviceId: '2702', backend: 'vulkan', kvCacheType: 'f16', flashAttention: 'on', ubatch: 512, slots: 4 },
      window: 32768,
      currentFreeBytes: Math.round(11.26 * GIB),
      cardName: 'NVIDIA GeForce RTX 4080 SUPER',
    });
    expect(v.kind).toBe('hold');
    if (v.kind === 'hold') {
      expect(v.run.id).toBe('A3-llama31-8b-32k');
      expect(v.headline).toMatch(/Measured to fit on NVIDIA GeForce RTX 4080 SUPER at 32,768 tokens/);
    }
  });

  it('L14: flash attention "auto" or unset NEVER counts as "on"; only runs that measured "auto" match "auto"/unset', () => {
    const base = { ...LLAMA8B, vendor: 'nvidia', deviceId: '2702', backend: 'vulkan', kvCacheType: 'f16', ubatch: 512, slots: 1 };
    expect(calibrationRunsFor({ ...base })).toEqual([]);
    expect(calibrationRunsFor({ ...base, flashAttention: 'auto' })).toEqual([]);
    expect(calibrationRunsFor({ ...base, flashAttention: 'off' })).toEqual([]);
    expect(calibrationRunsFor({ ...base, flashAttention: 'on' }).map((r) => r.id)).toEqual(['A3-llama31-8b-32k', 'A3-llama31-8b-64k', 'A3c-llama31-8b-32k', 'A3c-llama31-8b-64k', 'A3d-llama31-8b-40k', 'A3d-llama31-8b-48k']);

    // N2 run actually measured flashAttention: 'auto' at 4 slots
    const gemmaBase = { ...GEMMA4, vendor: 'amd', deviceId: '7551', backend: 'vulkan', kvCacheType: 'f16', ubatch: 512, slots: 4, hasSliding: true };
    expect(calibrationRunsFor({ ...gemmaBase, flashAttention: 'auto' }).map((r) => r.id)).toEqual(['N2-gemma4-26b-a4b-128k-np4']);
    expect(calibrationRunsFor({ ...gemmaBase }).map((r) => r.id)).toEqual(['N2-gemma4-26b-a4b-128k-np4']);
    expect(calibrationRunsFor({ ...gemmaBase, flashAttention: 'on' })).toEqual([]);
  });

  it('L15 & build: loadMode and build match strictly when supplied and are explicitly reported as unmatched when omitted', () => {
    const gemma1 = { ...GEMMA4, vendor: 'amd', deviceId: '7551', backend: 'vulkan', kvCacheType: 'f16', flashAttention: 'on' as const, ubatch: 512, slots: 1, hasSliding: true };
    // C2-gemma4 runs all used loadMode: 'none'
    expect(matchCalibrationRuns({ ...gemma1, loadMode: 'default' })).toEqual([]);
    expect(matchCalibrationRuns({ ...gemma1, loadMode: 'none', build: 'other-build' })).toEqual([]);
    const exact = matchCalibrationRuns({ ...gemma1, loadMode: 'none', build: BUILD });
    expect(exact.length).toBeGreaterThan(0);
    expect(exact[0]!.unmatched).toEqual([]);

    // Omitting loadMode and build reports both in unmatched and in the words shown
    const omitted = matchCalibrationRuns(gemma1);
    expect(omitted[0]!.unmatched).toEqual(['load mode (-lm none; default launch uses mmap)', `engine build (${BUILD})`]);
    const verdict = calibrationVerdictFor({ query: gemma1, window: 131072, currentFreeBytes: Math.round(31.27 * GIB), cardName: 'AMD Radeon AI PRO R9700' });
    expect(verdict.kind).toBe('hold');
    if (verdict.kind === 'hold') {
      expect(verdict.line).toContain('Not matched: load mode (-lm none; default launch uses mmap); engine build (llama.cpp build 12395 (winget, Vulkan)).');
    }
  });

  it('M5: hybrid recurrent models reject 1-slot holds when launched with >1 slot, while dense models allow them', () => {
    expect(isRecurrentArch('qwen35')).toBe(true);
    expect(isRecurrentArch('llama')).toBe(false);
    expect(isRecurrentArch('custom', true)).toBe(true);

    const q4Busy = { ...Q35_4B, vendor: 'amd', deviceId: '7551', backend: 'vulkan', kvCacheType: 'f16', flashAttention: 'on' as const, ubatch: 512, hasRecurrent: true };
    // At 1 slot (catalog): A2a-qwen35-4b-256k matches
    expect(calibrationRunsFor({ ...q4Busy, slots: 1 }).some((r) => r.id === 'A2a-qwen35-4b-256k')).toBe(true);
    // At 4 slots (header-only): 1-slot hold does NOT match
    expect(calibrationRunsFor({ ...q4Busy, slots: 4 }).some((r) => r.id === 'A2a-qwen35-4b-256k')).toBe(false);

    // Dense Llama 3.1 8B (not recurrent, not sliding): 1-slot hold still matches 4 unified slots
    expect(calibrationRunsFor({ ...LLAMA8B, vendor: 'nvidia', deviceId: '2702', backend: 'vulkan', kvCacheType: 'f16', flashAttention: 'on', ubatch: 512, slots: 4, hasRecurrent: false }).some((r) => r.id === 'A3-llama31-8b-32k')).toBe(true);
  });

  it('L9: spill blocks until currentFree >= freeBytesAtRun + sharedDeltaBytes (exact boundary)', () => {
    const spill = CALIBRATION_RUNS.find((r) => r.id === 'A3-q35-4b-192k')!;
    expect(spill.sharedDeltaBytes).toBe(1830 * MIB);
    const clearAt = spill.freeBytesAtRun + spill.sharedDeltaBytes!;
    expect(spillAppliesAt(clearAt - 1, spill.freeBytesAtRun, spill.sharedDeltaBytes)).toBe(true);
    expect(spillAppliesAt(clearAt, spill.freeBytesAtRun, spill.sharedDeltaBytes)).toBe(false);

    const query = { ...Q35_4B, vendor: 'nvidia', deviceId: '2702', backend: 'vulkan', kvCacheType: 'f16', flashAttention: 'on' as const, ubatch: 512, slots: 1, hasRecurrent: true };
    // 12.8 GiB free: below the spill's clearance and below A3c-q35-4b-192k's hold (12.927 GiB, less the 0.1 GiB tolerance)
    const below = calibrationVerdictFor({ query, window: 196608, currentFreeBytes: Math.round(12.8 * GIB), cardName: 'NVIDIA GeForce RTX 4080 SUPER' });
    expect(below.kind).toBe('spill');
    if (below.kind === 'spill') expect(below.line).toContain('spilled +1.8 GiB to shared memory');
    // Within that hold's tolerance the A3c hold (one monitor, 12.927 GiB free) answers the A3 spill, even under its clearance
    const heldThere = calibrationVerdictFor({ query, window: 196608, currentFreeBytes: clearAt - MIB, cardName: 'NVIDIA GeForce RTX 4080 SUPER' });
    expect(heldThere.kind).toBe('hold');
    if (heldThere.kind === 'hold') expect(heldThere.run.id).toBe('A3c-q35-4b-192k');
  });

  it('L11 & L16: tight holds (< 1.0 GiB spare) say so plainly, and free-memory wording matches above vs within 0.1 GiB', () => {
    // Tight hold: A2a-qwen35-4b-256k on busy R9700 (11.625 GiB free, 11.07 GiB VRAM -> 0.55 GiB spare)
    const q4Query = { ...Q35_4B, vendor: 'amd', deviceId: '7551', backend: 'vulkan', kvCacheType: 'f16', flashAttention: 'on' as const, ubatch: 512, slots: 1, hasRecurrent: true };
    const tight = calibrationVerdictFor({ query: q4Query, window: 262144, currentFreeBytes: 12481998848, cardName: 'AMD Radeon AI PRO R9700' });
    expect(tight.kind).toBe('hold');
    if (tight.kind === 'hold') {
      expect(tight.tight).toBe(true);
      expect(tight.headline).toContain('measured with 0.55 GiB to spare (under the usual 1.0 GiB margin)');
      expect(tight.line).toContain('at least the 11.6 GiB free when measured');
      expect(tight.line).not.toContain('within 0.1 GiB');
    }

    // Empty R9700 (31.27 GiB): picks A1b-qwen35-4b-256k (31.27 GiB), NOT A2a (11.63 GiB), and is NOT tight
    const roomy = calibrationVerdictFor({ query: q4Query, window: 262144, currentFreeBytes: 33576218624, cardName: 'AMD Radeon AI PRO R9700' });
    expect(roomy.kind).toBe('hold');
    if (roomy.kind === 'hold') {
      expect(roomy.run.id).toBe('A1b-qwen35-4b-256k');
      expect(roomy.tight).toBe(false);
      expect(roomy.line).not.toContain('within 0.1 GiB');
    }

    // Well above A3c-llama31-8b-32k (14.0 GiB vs 12.56 GiB; the highest-free hold at or under it): never says "within 0.1 GiB"
    const llamaQuery = { ...LLAMA8B, vendor: 'nvidia', deviceId: '2702', backend: 'vulkan', kvCacheType: 'f16', flashAttention: 'on' as const, ubatch: 512, slots: 4 };
    const above = calibrationVerdictFor({ query: llamaQuery, window: 32768, currentFreeBytes: Math.round(14.0 * GIB), cardName: 'NVIDIA GeForce RTX 4080 SUPER' });
    expect(above.kind).toBe('hold');
    if (above.kind === 'hold') {
      expect(above.run.id).toBe('A3c-llama31-8b-32k');
      expect(above.line).toContain('at least the 12.6 GiB free when measured');
      expect(above.line).not.toContain('within 0.1 GiB');
    }

    // Below A3-llama31-8b-32k within 0.1 GiB (11.20 GiB vs 11.263 GiB): DOES say "within 0.1 GiB"
    const withinTol = calibrationVerdictFor({ query: llamaQuery, window: 32768, currentFreeBytes: Math.round(11.20 * GIB), cardName: 'NVIDIA GeForce RTX 4080 SUPER' });
    expect(withinTol.kind).toBe('hold');
    if (withinTol.kind === 'hold') {
      expect(withinTol.line).toContain('within 0.1 GiB');
    }
  });

  it('P3: planFlashAttention decides one condition for plan and launch across read, unsupported, and unread help', () => {
    expect(planFlashAttention({ capabilities: { flashAttention: true } })).toEqual({ value: 'on', emit: true });
    expect(planFlashAttention({ catalogFa: 'off', capabilities: { flashAttention: true } })).toEqual({ value: 'off', emit: true });
    const unsupported = planFlashAttention({ catalogFa: 'on', capabilities: { flashAttention: false } });
    expect(unsupported).toMatchObject({ value: undefined, emit: false });
    expect(unsupported.note).toMatch(/does not list --flash-attn values/);
    const unread = planFlashAttention({ capabilities: undefined });
    expect(unread).toMatchObject({ value: undefined, emit: false });
    expect(unread.note).toMatch(/--help has not been read yet/);
    expect(planFlashAttention({ catalogFa: 'on', capabilities: undefined })).toEqual({ value: 'on', emit: true });
  });
});
