import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DEFAULT_MARGIN_BYTES, KV_BYTES, TIGHT_ROOM_BYTES, WINDOWS_DISPLAY_RESERVE_BYTES, estimateFit, kvCacheBytesFor, windowScratchBytesFor, type FitArch, type FitCard } from './local-hardware';
import { CALIBRATION_RUNS, NVIDIA_DRIVER_RESERVED_MIB, calibrationVerdictFor } from './local-calibration-runs';

/**
 * The estimator against the measurement records themselves (runs.jsonl), not hand-made fixtures: every run that loaded
 * (or was halted) in every session is fed to estimateFit with its own model, window, KV type, slots and baseline free
 * memory, on its own card as the app would read it, and the verdict is compared with what the run did.
 *
 * - The RTX 4080 SUPER (sessions A3, A3c, A3d): the owner's 2.2 GiB decision and "tight, may spill" (2026-11-24). Every
 *   spilled run must read "tight" or "does not fit", every held run "fits" or "tight".
 * - Every session: no run that held may read "does not fit" on the estimate alone (the owner's rule that no verdict gets
 *   stricter without a record behind it), apart from the listed exceptions with their reasons.
 *
 * Held or spilled is read from CALIBRATION_RUNS (the curated reading of each run; the literal 256 MiB flag is not used:
 * results doc, "Spill readings: what counts"), plus A3c-q35-4b-192k and A3c-q35-9b-128k as held (their dedicated memory
 * rose to the models' full size) and the two halted Llama 3.1 8B 65,536 runs as spilled.
 */

const GIB = 1024 ** 3, MIB = 1024 ** 2;
const RECORDS = new URL('../docs/research/measurements/estimator-calibration-2026-11/runs.jsonl', import.meta.url);
const A3_SESSIONS = new Set(['A3-4080-vulkan', 'A3c-4080-one-monitor-vulkan', 'A3d-4080-one-monitor-ceiling-vulkan']);

interface RunRecord {
  kind: string; id: string; session: string; outcome: string; spilled?: boolean;
  card: { name: string; pci: string; drivesDisplay: boolean };
  model: { bytes: number; architecture: string; layers: number; kvHeads: number; keyLength: number; valueLength: number };
  flags: { ctx: number; np: number; ctk: string; fa: string; ub: number | null };
  estimatorKvBytes: number;
  cardTotalBytes: number;
  baseline: { nvidiaUsedMiB?: number; nvidiaTotalMiB?: number; cardDedicated: number };
}

/** Gemma 4 26B A4B's header layout (5 full-attention layers, 25 sliding with a 1,024-token window): the runner recorded a
 * flattened layer count, while the app reads the sliding layout from the header (C2-gemma4-* match it to the byte). */
const GEMMA4_ARCH: FitArch = { layers: 30, kvHeads: 7, keyLength: 512, valueLength: 512, sliding: { window: 1024, fullLayers: 5, fullKvHeads: 2, fullKeyLength: 512, fullValueLength: 512, slidingLayers: 25, slidingKvHeads: 8, slidingKeyLength: 256, slidingValueLength: 256 } };

const all = readFileSync(RECORDS, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l) as RunRecord)
  .filter((r) => r.kind === 'run' && (r.outcome === 'loaded' || r.outcome === 'halted'));

/** Runs not in CALIBRATION_RUNS, read by the results doc. */
const READING: Record<string, 'held' | 'spilled'> = {
  'C2-qwen36-35b-a3b-256k': 'held', // literal flag only: all 41 layers on the card, decode held at 124 tok/s (inferred)
};
/** Runs whose outcome is not a video-memory one: never judged. */
const NOT_JUDGED: Record<string, string> = {
  'C-qwen36-35b-a3b-128k': 'halted on host RAM under the memory map (8 GiB free RAM stop), not on the card',
};

const judged = all.filter((r) => !(r.id in NOT_JUDGED)).map((r) => {
  const nvidia = r.card.pci.startsWith('10de');
  const freeBytes = nvidia ? (r.baseline.nvidiaTotalMiB! - r.baseline.nvidiaUsedMiB! - NVIDIA_DRIVER_RESERVED_MIB) * MIB : r.cardTotalBytes - r.baseline.cardDedicated;
  const card: FitCard = { id: r.card.pci, name: r.card.name, vendor: nvidia ? 'nvidia' : 'amd', totalBytes: r.cardTotalBytes, freeBytes, integrated: false, drivesDisplay: r.card.drivesDisplay, platform: 'win32' };
  const arch: FitArch = r.model.architecture === 'gemma4' ? GEMMA4_ARCH : { layers: r.model.layers, kvHeads: r.model.kvHeads, keyLength: r.model.keyLength, valueLength: r.model.valueLength };
  const fit = estimateFit({ fileBytes: r.model.bytes, contextTokens: r.flags.ctx, arch, kvCacheType: r.flags.ctk, slots: r.flags.np }, [card]);
  const cal = CALIBRATION_RUNS.find((c) => c.id === r.id);
  const reading = cal ? (cal.spilled ? 'spilled' : 'held') : READING[r.id] ?? (r.outcome === 'halted' ? 'spilled' : undefined);
  const state = fit.verdict === 'fits' ? (fit.tight ? 'tight' : 'fits') : fit.verdict === 'no' ? 'no' : fit.verdict;
  // room left after the need, in GiB (negative when it does not fit)
  const room = (freeBytes - DEFAULT_MARGIN_BYTES - (fit.marginBytes - DEFAULT_MARGIN_BYTES) - (card.vendor === 'nvidia' && card.drivesDisplay ? WINDOWS_DISPLAY_RESERVE_BYTES : 0) - fit.needBytes!) / GIB;
  return { id: r.id, a3: A3_SESSIONS.has(r.session), card: nvidia ? 'RTX 4080 SUPER' : 'R9700', reading, state, room, fit, r, freeBytes };
});

describe('The estimator against every loaded run in runs.jsonl', () => {
  it('reads every run, each with a held or spilled reading, and the KV cache matches what the runner recorded (Gemma 4 by its header layout)', () => {
    expect(judged.length + Object.keys(NOT_JUDGED).length).toBe(all.length);
    for (const j of judged) {
      expect(j.reading, j.id).toBeDefined();
      if (j.r.model.architecture !== 'gemma4') expect(j.fit.kvBytes, j.id).toBe(j.r.estimatorKvBytes);
    }
  });

  it('no run that held reads "does not fit" on the estimate alone, on any card', () => {
    const wrong = judged.filter((j) => j.reading === 'held' && j.state === 'no').map((j) => `${j.id} (${j.room.toFixed(3)} GiB)`);
    expect(wrong).toEqual([]);
  });

  it('the window term and the reserve touch only the NVIDIA display card under Windows: every R9700 run is judged on weights + KV + 1.0 GiB margin', () => {
    for (const j of judged.filter((x) => x.card === 'R9700')) {
      expect(j.fit.scratchBytes, j.id).toBe(0);
      expect(j.fit.tight, j.id).toBeUndefined();
    }
  });
});

describe('RTX 4080 SUPER (A3, A3c, A3d): 2.2 GiB kept back and "tight, may spill"', () => {
  const a3 = judged.filter((j) => j.a3);

  it('keeps 2.2 GiB of nvidia-smi free memory back (1.0 GiB margin + 1.2 GiB display reserve) and counts the window term', () => {
    expect(DEFAULT_MARGIN_BYTES + WINDOWS_DISPLAY_RESERVE_BYTES).toBeCloseTo(2.2 * GIB, 0);
    expect(TIGHT_ROOM_BYTES).toBe(0.5 * GIB);
    expect(a3).toHaveLength(24);
    for (const j of a3) {
      expect(j.fit.kvBytes).toBe(kvCacheBytesFor(j.r.flags.ctx, j.r.model, KV_BYTES[j.r.flags.ctk]!, j.r.flags.np));
      if (j.state !== 'no') expect(j.fit.scratchBytes, j.id).toBe(windowScratchBytesFor(j.r.flags.ctx));
    }
  });

  it('acceptance: every spilled run reads "tight" or "does not fit" (none a plain fit), every held run "fits" or "tight"', () => {
    const wrong = a3.filter((j) => (j.reading === 'spilled' && j.state === 'fits') || (j.reading === 'held' && j.state === 'no')).map((j) => `${j.id}: ${j.reading}, ${j.state}`);
    expect(wrong).toEqual([]);
  });

  it('names the runs that read "tight", with the room the estimate saw: the one held run and the three spilled runs inside the 0.5 GiB error', () => {
    const tight = Object.fromEntries(a3.filter((j) => j.state === 'tight').map((j) => [j.id, `${j.reading} ${j.room.toFixed(3)}`]));
    expect(tight).toEqual({
      'A3-q35-4b-192k': 'spilled 0.027',
      'A3-llama31-8b-32k': 'held 0.417',
      'A3d-q35-4b-224k': 'spilled 0.475',
      'A3d-q35-9b-160k': 'spilled 0.157',
    });
  });

  it('through the measured-run layer (this exact file on this card), every run reads as it did', () => {
    const SHA: Record<number, string> = Object.fromEntries(CALIBRATION_RUNS.map((c) => [c.file.bytes, c.file.sha256]));
    const wrong: string[] = [];
    for (const j of a3) {
      const v = calibrationVerdictFor({
        query: { bytes: j.r.model.bytes, sha256: SHA[j.r.model.bytes]!, vendor: 'nvidia', deviceId: '2702', backend: 'vulkan', kvCacheType: j.r.flags.ctk, flashAttention: 'on', ubatch: 512, slots: 1, hasRecurrent: !j.id.includes('llama') },
        window: j.r.flags.ctx, currentFreeBytes: j.freeBytes, cardName: 'NVIDIA GeForce RTX 4080 SUPER',
      });
      const says = v.kind === 'hold' ? 'held' : v.kind === 'spill' ? 'spilled' : 'none';
      if (says !== j.reading) wrong.push(`${j.id}: ${says}`);
    }
    expect(wrong).toEqual([]);
  });
});
