import { describe, it, expect } from 'vitest';
import { CANNOT_KNOW, DEFAULT_MARGIN_BYTES, DEFAULT_SLOTS, DESKTOP_FALLBACK_BYTES, DISPLAY_CARD_CAUTION, SWA_UBATCH_CELLS, WINDOWS_DISPLAY_RESERVE_BYTES, WINDOWS_DISPLAY_RESERVE_CAVEAT, assumedDesktopFor, displayReserveFor, estimateFit, fitCards, kvCacheBytesFor, parseParameterCount, quantFromName, type FitArch, type FitCard } from './local-hardware';

/** The fit estimate (upgrade plan 4.1, 2026-11-10): its arithmetic, and what it says it cannot know. */

const GIB = 1024 ** 3;
const R9700: FitCard = { id: 'r', name: 'AMD Radeon AI PRO R9700', vendor: 'amd', totalBytes: 31.72 * GIB, freeBytes: 31.7 * GIB, integrated: false };
const RTX: FitCard = { id: 'n', name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia', totalBytes: 16 * GIB, freeBytes: 11.5 * GIB, integrated: false };
const IGPU: FitCard = { id: 'i', name: 'AMD Radeon(TM) Graphics', vendor: 'amd', totalBytes: 47.5 * GIB, freeBytes: 47.5 * GIB, integrated: true };
const ARCH = { layers: 36, kvHeads: 8, keyLength: 128, valueLength: 128 };

describe('Fit: the arithmetic', () => {
  it('weights + KV + margin on the card with the most room, every step shown', () => {
    const a = estimateFit({ fileBytes: 5 * GIB, quantization: 'Q4_K_M', contextTokens: 32768, arch: ARCH }, [RTX, R9700]);
    // KV = 32,768 × 36 × 8 × 256 × 2 bytes = 4,831,838,208 bytes = 4.5 GiB
    expect(a.kvBytes).toBe(32768 * 36 * 8 * 256 * 2);
    expect(a).toMatchObject({ verdict: 'fits', weightsBytes: 5 * GIB, marginBytes: DEFAULT_MARGIN_BYTES, basis: 'free', placement: { kind: 'one-card', cards: ['AMD Radeon AI PRO R9700'] } });
    // no display reserve on these cards, so no window term either: the need is weights + KV cache
    expect(a.scratchBytes).toBe(0);
    expect(a.needBytes).toBe(5 * GIB + 32768 * 36 * 8 * 256 * 2);
    expect(a.lines).toEqual([
      'Weights ≈ the file size: 5.0 GiB (Q4_K_M).',
      'KV cache = 32,768 tokens × 36 layers × 8 KV heads × (128 + 128) × 2 bytes (f16) = 4.5 GiB.',
      'NVIDIA GeForce RTX 4080 SUPER: 11.5 GiB free − 1.0 GiB margin = 10.5 GiB room.',
      'AMD Radeon AI PRO R9700: 31.7 GiB free − 1.0 GiB margin = 30.7 GiB room.',
      'Needed: 5.0 GiB + 4.5 GiB = 9.5 GiB. AMD Radeon AI PRO R9700 has 30.7 GiB room, leaving 21.2 GiB.',
    ]);
    expect(a.headline).toBe('Likely to fit on AMD Radeon AI PRO R9700, with about 21.2 GiB to spare.');
  });

  it('a q8_0 KV cache takes a little over half of f16', () => {
    const f16 = estimateFit({ fileBytes: GIB, contextTokens: 8192, arch: ARCH }, [R9700]).kvBytes!;
    const q8 = estimateFit({ fileBytes: GIB, contextTokens: 8192, arch: ARCH, kvCacheType: 'q8_0' }, [R9700]).kvBytes!;
    expect(q8 / f16).toBeCloseTo(34 / 64, 5);
  });

  it('only split across cards: every card keeps its margin, and two makes need a backend that drives both', () => {
    const a = estimateFit({ fileBytes: 36 * GIB, contextTokens: 8192, arch: { layers: 64, kvHeads: 4, keyLength: 128, valueLength: 128 } }, [R9700, RTX]);
    expect(a.verdict).toBe('split');
    expect(a.placement).toEqual({ kind: 'split', cards: ['AMD Radeon AI PRO R9700', 'NVIDIA GeForce RTX 4080 SUPER'] });
    expect(a.lines.join('\n')).toMatch(/together they have 41\.2 GiB, each keeping its own margin/);
    expect(a.lines.join('\n')).toMatch(/llama\.cpp can/);
  });

  it('too big for video memory: no, with the shortfall, and the slower system-RAM route when there is room for it', () => {
    const a = estimateFit({ fileBytes: 60 * GIB, contextTokens: 4096, arch: ARCH, systemFreeBytes: 30 * GIB }, [R9700, RTX]);
    expect(a.verdict).toBe('no');
    expect(a.headline).toMatch(/^Unlikely to fit in video memory: it needs about 60\.6 GiB, and the cards together have 41\.2 GiB room\.$/);
    expect(a.lines.join('\n')).toMatch(/kept in system RAM \(30\.0 GiB available now\)/);
  });
});

describe('Fit: honest about what is unknown', () => {
  it('no layer and head counts: the weights fit, the context\'s memory is unknown, the room left is said', () => {
    const a = estimateFit({ fileBytes: 5 * GIB, quantization: 'Q4_K_M', contextTokens: 32768 }, [R9700]);
    expect(a.verdict).toBe('weights-fit');
    expect(a.kvBytes).toBeNull();
    expect(a.lines[1]).toBe('KV cache for 32,768 tokens: unknown. It needs the model\'s layer count, KV head count and head size (its GGUF header), which were not given.');
    expect(a.headline).toBe('The weights fit on AMD Radeon AI PRO R9700, with 25.7 GiB left for the context. Whether 32,768 tokens fit in that is unknown.');
  });

  it('integrated graphics never count, however much "memory" they report', () => {
    const a = estimateFit({ fileBytes: 40 * GIB, contextTokens: 4096, arch: ARCH }, [IGPU]);
    expect(a.verdict).toBe('unknown');
    expect(a.lines.join('\n')).toMatch(/AMD Radeon\(TM\) Graphics is left out: it is the processor's own graphics/);
    expect(a.headline).toMatch(/No graphics card with a known amount of memory/);
  });

  it('no file size: parameters × bits per weight when the quantisation is known, otherwise unknown', () => {
    const est = estimateFit({ parameters: 27e9, quantization: 'q4_k_m', contextTokens: 8192, arch: ARCH }, [R9700]);
    expect(est.weightsBytes).toBeCloseTo(27e9 * 4.89 / 8, 0);
    expect(est.lines[0]).toMatch(/27\.00 billion parameters × about 4\.89 bits each \(Q4_K_M\) ÷ 8 = 15\.4 GiB\. No file size was given, so this is rougher\./);
    expect(estimateFit({ parameters: 27e9, quantization: 'EXL2', contextTokens: 8192 }, [R9700])).toMatchObject({ verdict: 'unknown', weightsBytes: null });
    expect(estimateFit({ contextTokens: 8192 }, [R9700]).lines[0]).toMatch(/no file size and no parameter count/);
  });

  it('free memory unknown: the total stands in and the answer says it is optimistic; no memory at all is left out', () => {
    const a = estimateFit({ fileBytes: 5 * GIB, contextTokens: 4096, arch: ARCH }, [{ ...R9700, freeBytes: null }, { ...RTX, totalBytes: null, freeBytes: null }]);
    expect(a.basis).toBe('total');
    expect(a.lines.join('\n')).toMatch(/31\.7 GiB in total \(free not known\)/);
    expect(a.lines.join('\n')).toMatch(/optimistic/);
    expect(a.lines.join('\n')).toMatch(/NVIDIA GeForce RTX 4080 SUPER is left out: its memory could not be read/);
  });

  it('every answer carries what cannot be known without loading the model: speed and the exact overhead among them', () => {
    for (const a of [estimateFit({ fileBytes: GIB, contextTokens: 4096, arch: ARCH }, [R9700]), estimateFit({ contextTokens: 4096 }, [])]) {
      expect(a.cannotKnow).toEqual([...CANNOT_KNOW]);
      expect(a.cannotKnow.join(' ')).toMatch(/Speed/);
      expect(a.cannotKnow.join(' ')).toMatch(/exact overhead/);
    }
  });
});

describe('Fit: inputs from model lists', () => {
  it('reads the quantisation from a model name and a parameter count as Ollama and LM Studio write it', () => {
    expect(quantFromName('qwen3-8b-Q4_K_M.gguf')).toBe('Q4_K_M');
    expect(quantFromName('Qwen3.8-27B-IQ3_XXS')).toBe('IQ3_XXS');
    expect(quantFromName('model-bf16')).toBe('BF16');
    expect(quantFromName('llama3:latest')).toBeUndefined();
    expect(parseParameterCount('7.6B')).toBe(7.6e9);
    expect(parseParameterCount('350M')).toBe(350e6);
    expect(parseParameterCount(8e9)).toBe(8e9);
    expect(parseParameterCount('lots')).toBeUndefined();
  });

  it('fitCards takes a profile\'s cards with their free memory and integrated mark', () => {
    const cards = fitCards({ gpus: [{ id: 'g', name: 'Card', vendor: 'amd', vendorId: '1002', deviceId: '7551', driver: null, integrated: { value: false, source: 'vulkaninfo' }, dedicatedTotalBytes: { value: 32 * GIB, source: 'dxgi-registry' }, dedicatedUsedBytes: { value: GIB, source: 'gpu-counters' }, dedicatedFreeBytes: { value: 31 * GIB, source: 'gpu-counters' } }] });
    expect(cards).toEqual([{ id: 'g', name: 'Card', vendor: 'amd', totalBytes: 32 * GIB, freeBytes: 31 * GIB, integrated: false }]);
    const withDisplay = fitCards({ platform: 'win32', gpus: [{ id: 'n', name: 'RTX', vendor: 'nvidia', vendorId: '10de', deviceId: '2702', driver: null, integrated: { value: false, source: 'vulkaninfo' }, drivesDisplay: { value: true, source: 'display-config' }, dedicatedTotalBytes: { value: 16 * GIB, source: 'nvidia-smi' }, dedicatedUsedBytes: { value: 4.5 * GIB, source: 'nvidia-smi' }, dedicatedFreeBytes: { value: 11.5 * GIB, source: 'nvidia-smi' } }] });
    expect(withDisplay).toEqual([{ id: 'n', name: 'RTX', vendor: 'nvidia', totalBytes: 16 * GIB, freeBytes: 11.5 * GIB, integrated: false, drivesDisplay: true, platform: 'win32' }]);
  });
});

describe('Fit: calibration (2026-11-24)', () => {
  // Qwen3.5 9B Q4_K_M: 5.29 GiB weights, 8 full-attention layers (spread over 32) × 4 KV heads × (256+256) = 32 KiB/token -> 4.00 GiB at 128K
  const Q9_BYTES = 5680522464;
  const Q9_ARCH: FitArch = { layers: 32, kvHeads: 1, keyLength: 256, valueLength: 256 };

  it('keeps 2.2 GiB back (margin + 1.2 GiB display reserve) ONLY on an NVIDIA card driving a Windows display, and adds a plain caution whenever a usable card drives a display', () => {
    const rtxDisplay: FitCard = { ...RTX, freeBytes: 11.26 * GIB, drivesDisplay: true, platform: 'win32' };
    const amdDisplay: FitCard = { ...R9700, freeBytes: 11.26 * GIB, drivesDisplay: true, platform: 'win32' };
    const intelDisplay: FitCard = { id: 'arc', name: 'Intel Arc Pro B70', vendor: 'intel', totalBytes: 16 * GIB, freeBytes: 11.26 * GIB, integrated: false, drivesDisplay: true, platform: 'win32' };
    const r9700Headless: FitCard = { ...R9700, freeBytes: 11.63 * GIB, drivesDisplay: false, platform: 'win32' };
    const rtxUnknown: FitCard = { ...RTX, freeBytes: 11.26 * GIB, drivesDisplay: null, platform: 'win32' };
    const rtxLinux: FitCard = { ...RTX, freeBytes: 11.26 * GIB, drivesDisplay: true, platform: 'linux' };

    expect(WINDOWS_DISPLAY_RESERVE_BYTES).toBe(1.2 * GIB);
    expect(displayReserveFor(rtxDisplay)).toBe(WINDOWS_DISPLAY_RESERVE_BYTES);
    for (const card of [amdDisplay, intelDisplay, r9700Headless, rtxUnknown, rtxLinux]) expect(displayReserveFor(card)).toBe(0);
    // Qwen3.5 9B @ 131K needs 5.29 + 4.00 KV + 0.25 window term = 9.54 GiB. On the NVIDIA display card under Windows
    // (A3-q35-9b-128k spilled at 11.24 GiB free): 11.26 - 1.0 - 1.2 = 9.06 GiB room, refused.
    const onRtx = estimateFit({ fileBytes: Q9_BYTES, contextTokens: 131072, arch: Q9_ARCH }, [rtxDisplay]);
    expect(onRtx.verdict).toBe('no');
    expect(onRtx.lines.join('\n')).toContain('1.0 GiB margin − 1.2 GiB display reserve');
    expect(onRtx.lines).toContain(WINDOWS_DISPLAY_RESERVE_CAVEAT);
    expect(onRtx.lines).toContain(DISPLAY_CARD_CAUTION);
    // AMD and Intel display cards (unmeasured) and NVIDIA off Windows keep only the margin, with the caution
    for (const card of [amdDisplay, intelDisplay, rtxLinux]) {
      const fit = estimateFit({ fileBytes: Q9_BYTES, contextTokens: 131072, arch: Q9_ARCH }, [card]);
      expect(fit.verdict).toBe('fits');
      expect(fit.lines).toContain(DISPLAY_CARD_CAUTION);
      expect(fit.cannotKnow).toContain(DISPLAY_CARD_CAUTION);
      expect(fit.lines.join('\n')).not.toMatch(/display reserve/i);
    }

    // Headless and unknown-display cards do not emit the display-card caution
    for (const card of [r9700Headless, rtxUnknown]) {
      const fit = estimateFit({ fileBytes: Q9_BYTES, contextTokens: 131072, arch: Q9_ARCH }, [card]);
      expect(fit.verdict).toBe('fits');
      expect(fit.lines).not.toContain(DISPLAY_CARD_CAUTION);
      expect(fit.cannotKnow).not.toContain(DISPLAY_CARD_CAUTION);
    }
  });

  it('keeps the 3.0 GiB desktop fallback when free memory is unread (unless headless)', () => {
    expect(DESKTOP_FALLBACK_BYTES).toBe(3 * GIB);
    expect(assumedDesktopFor({ totalBytes: 16 * GIB, freeBytes: 11.5 * GIB, drivesDisplay: true })).toBe(0);
    expect(assumedDesktopFor({ totalBytes: 16 * GIB, freeBytes: null, drivesDisplay: true })).toBe(3 * GIB);
    expect(assumedDesktopFor({ totalBytes: 16 * GIB, freeBytes: null, drivesDisplay: null })).toBe(3 * GIB);
    expect(assumedDesktopFor({ totalBytes: 16 * GIB, freeBytes: null, drivesDisplay: undefined })).toBe(3 * GIB);
    expect(assumedDesktopFor({ totalBytes: 32 * GIB, freeBytes: null, drivesDisplay: false })).toBe(0);
  });

  it('L1: a window refused within 0.1 GiB of the line says "at the edge" in both headline and lines', () => {
    // Llama 3.1 8B Q4_K_M @ 32K at the A3 desktop (11.26 GiB free) held, and the estimate says so: 4.583 weights + 4.000 KV
    // + 0.063 window term = 8.646 GiB against 11.26 - 1.0 - 1.2 = 9.06 GiB room
    expect(estimateFit({ fileBytes: 4920739200, contextTokens: 32768, arch: { layers: 32, kvHeads: 8, keyLength: 128, valueLength: 128 } }, [{ ...RTX, freeBytes: Math.round(11.26 * GIB), drivesDisplay: true, platform: 'win32' }]).verdict).toBe('fits');
    // 10.8 GiB free: 10.8 - 2.2 = 8.6 GiB room, about 50 MiB short (within 0.1 GiB)
    const rtxTight: FitCard = { ...RTX, freeBytes: Math.round(10.8 * GIB), drivesDisplay: true, platform: 'win32' };
    const edge = estimateFit({ fileBytes: 4920739200, contextTokens: 32768, arch: { layers: 32, kvHeads: 8, keyLength: 128, valueLength: 128 } }, [rtxTight]);
    expect(edge.verdict).toBe('no');
    expect(edge.headline).toMatch(/at the edge/i);
    expect(edge.lines.some(l => /^At the edge:/.test(l))).toBe(true);
    // Short by > 0.1 GiB: not labelled "at the edge"
    const far = estimateFit({ fileBytes: 6 * GIB, contextTokens: 32768, arch: { layers: 32, kvHeads: 8, keyLength: 128, valueLength: 128 } }, [rtxTight]);
    expect(far.verdict).toBe('no');
    expect(far.headline).not.toMatch(/at the edge/i);
  });

  it('sliding-window KV matches llama-server across all C2-gemma4-26b-a4b runs to 0.00 GiB', () => {
    const gemma4Arch: FitArch = {
      layers: 30, kvHeads: 7, keyLength: 512, valueLength: 512,
      sliding: {
        window: 1024,
        fullLayers: 5, fullKvHeads: 2, fullKeyLength: 512, fullValueLength: 512,
        slidingLayers: 25, slidingKvHeads: 8, slidingKeyLength: 256, slidingValueLength: 256,
      },
    };
    expect(SWA_UBATCH_CELLS).toBe(512);
    // Exact byte matches to C2-gemma4-26b-a4b-4k..256k (300 MiB SWA + full KV) and q8_0
    expect(kvCacheBytesFor(4096, gemma4Arch, 2) / GIB).toBeCloseTo(380 / 1024, 6);
    expect(kvCacheBytesFor(32768, gemma4Arch, 2) / GIB).toBeCloseTo(940 / 1024, 6);
    expect(kvCacheBytesFor(65536, gemma4Arch, 2) / GIB).toBeCloseTo(1580 / 1024, 6);
    expect(kvCacheBytesFor(131072, gemma4Arch, 2) / GIB).toBeCloseTo(2860 / 1024, 6);
    expect(kvCacheBytesFor(262144, gemma4Arch, 2) / GIB).toBeCloseTo(5420 / 1024, 6);
    expect(kvCacheBytesFor(131072, gemma4Arch, 34 / 32) / GIB).toBeCloseTo((2860 * 34 / 64) / 1024, 6);
    // N2: Verified empirically on R9700 with llama-server build 12395 default auto slots (n_parallel = 4, kv_unified = true):
    // 2560 MiB non-SWA + 900 MiB SWA (4,608 cells = 1,024 * 4 + 512) = 3,460 MiB
    expect(DEFAULT_SLOTS).toBe(4);
    expect(kvCacheBytesFor(131072, gemma4Arch, 2, DEFAULT_SLOTS) / GIB).toBeCloseTo(3460 / 1024, 6);
    expect(kvCacheBytesFor(262144, gemma4Arch, 2, DEFAULT_SLOTS) / GIB).toBeCloseTo(6020 / 1024, 6);

    const fit256k = estimateFit({ fileBytes: 17911033984, contextTokens: 262144, arch: gemma4Arch }, [{ ...R9700, drivesDisplay: false, platform: 'win32' }]);
    expect(fit256k.verdict).toBe('fits');
    expect(fit256k.lines[1]).toContain('5 full layers');
    expect(fit256k.lines[1]).toContain('25 sliding layers');
    expect(fit256k.lines[1]).toContain('4 slots');

    // N2: On a tight 23.2 GiB-free card, Gemma 4 26B (16.68 GiB) @ 256K fits at 1 slot (22.97 GiB) but is refused at default 4 slots (23.56 GiB)
    const tightCard: FitCard = { ...R9700, freeBytes: Math.round(23.2 * GIB), drivesDisplay: false, platform: 'win32' };
    expect(estimateFit({ fileBytes: 17911033984, contextTokens: 262144, arch: gemma4Arch, slots: 1 }, [tightCard]).verdict).toBe('fits');
    expect(estimateFit({ fileBytes: 17911033984, contextTokens: 262144, arch: gemma4Arch }, [tightCard]).verdict).toBe('no');
  });
});
