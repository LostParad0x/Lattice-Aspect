import { describe, expect, it } from 'vitest';
import { DISPLAY_CARD_CAUTION, TIGHT_WORDS, WINDOWS_DISPLAY_RESERVE_CAVEAT, cardRoomFor, fitCards, type GpuFact, type HardwareProfile } from './local-hardware.js';
import { archOf, modelFit, type GgufFacts, type LibraryModel } from './local-models.js';
import { windowChoices, windowLadder } from './local-setup.js';
import { openView } from './local-hub-search.js';
import { failureWhy, roomFacts, runPlan } from './local-assessment-view.js';
import { evaluateCompatibility, queryCompatibilityTable, type IntelModel } from './local-intelligence.js';
import { analyzeHuggingFaceRepo, type HfRepoInspection } from './local-hf-analyzer.js';
import type { HubListing } from './local-hub.js';
import type { LlamaCapabilities } from './local-profiles.js';
import { parseGgufHeader } from '../server/local/gguf.js';
import { libraryFit } from '../client/src/panels/LocalModelLibrary.js';

/**
 * Cross-consumer estimator agreement (2026-11-24 calibration, P2/P3):
 * Proves all six consumers—called in production shapes—agree on fit verdicts, cautions, and measured calibration holds/spills:
 *  1. Setup walk: windowChoices
 *  2. One-press card: windowLadder
 *  3. Find a model on Hugging Face: openView
 *  4. Library panel: libraryFit (LocalModelLibrary.tsx -> modelFit)
 *  5. Benchmarks table: queryCompatibilityTable (local-intelligence.ts -> evaluateCompatibility)
 *  6. Model Intelligence: analyzeHuggingFaceRepo
 */

const GIB = 1024 ** 3, MIB = 1024 ** 2;
const SHA = 'a'.repeat(40), H = 'b'.repeat(64);
const CAPABLE_FA: LlamaCapabilities = { flags: ['--flash-attn', '--kv-unified', '-np'], specTypes: [], kvTypes: [], loadModes: [], flashAttention: true, at: '2026-11-24T00:00:00Z' };

const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n: number | bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const gstr = (s: string) => { const b = Buffer.from(s, 'utf8'); return Buffer.concat([u64(b.length), b]); };
type Kind = 'u32' | 'str' | 'u32[]' | 'bool[]';
function gval(kind: Kind, v: unknown): Buffer {
  if (kind === 'u32') return Buffer.concat([u32(4), u32(v as number)]);
  if (kind === 'str') return Buffer.concat([u32(8), gstr(v as string)]);
  if (kind === 'u32[]') return Buffer.concat([u32(9), u32(4), u64((v as number[]).length), ...(v as number[]).map(u32)]);
  return Buffer.concat([u32(9), u32(7), u64((v as boolean[]).length), Buffer.from((v as boolean[]).map(b => b ? 1 : 0))]);
}
function parseFixture(kv: Array<[string, Kind, unknown]>): GgufFacts {
  const buf = Buffer.concat([Buffer.from('GGUF'), u32(3), u64(0), u64(kv.length), ...kv.flatMap(([k, kind, v]) => [gstr(k), gval(kind, v)])]);
  const r = parseGgufHeader(buf);
  if (r.kind !== 'ok') throw new Error(`bad fixture: ${JSON.stringify(r)}`);
  return r.facts;
}

const makeGpu = (id: string, name: string, vendor: GpuFact['vendor'], deviceId: string, totalBytes: number, freeBytes: number | null, drivesDisplay?: boolean | null): GpuFact => ({
  id, name, vendor, vendorId: vendor === 'nvidia' ? '10de' : '1002', deviceId, driver: null,
  integrated: { value: false, source: 'vulkaninfo' },
  ...(drivesDisplay !== undefined ? { drivesDisplay: { value: drivesDisplay, source: drivesDisplay === null ? 'none' : 'display-config' } } : {}),
  dedicatedTotalBytes: { value: totalBytes, source: vendor === 'nvidia' ? 'nvidia-smi' : 'dxgi-registry' },
  dedicatedUsedBytes: { value: freeBytes === null ? null : totalBytes - freeBytes, source: freeBytes === null ? 'none' : 'gpu-counters' },
  dedicatedFreeBytes: { value: freeBytes, source: freeBytes === null ? 'none' : 'gpu-counters' },
});
const makeHw = (g: GpuFact, platform = 'win32'): HardwareProfile => ({
  at: '2026-11-24T00:00:00Z', tookMs: 1, platform, gpus: [g], left: [],
  memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 40 * GIB, source: 'node-os' } },
  routes: [{ name: 'Vulkan', state: 'available', evidence: 'vulkan-1.dll', source: 'system32' }],
  sources: [], notes: [],
});

const libModel = (fileName: string, bytes: number, facts: GgufFacts, sha256?: string): LibraryModel => ({
  id: fileName, folder: 'D:\\Models', path: `D:\\Models\\${fileName}`, relative: fileName, fileName,
  format: 'gguf', role: 'model', bytes, parts: { found: 1, expected: null }, modifiedAt: '2026-11-24T00:00:00Z',
  header: { state: 'read', facts, readBytes: 4096 }, usedBy: [],
  ...(sha256 ? { record: { repo: 'org/repo', revision: SHA, sha256, bytes, verified: true, holds: true } } : {}),
});

/** Run all six consumers through their production callers at `ctx` and return whether each says the model fits GPU-resident. */
function runAllSix(opts: { repo: string; fileName: string; bytes: number; facts: GgufFacts; hw: HardwareProfile; ctx: number; sha256?: string; capabilities?: LlamaCapabilities | null; slots?: number }) {
  const { repo, fileName, bytes, facts, hw, ctx, sha256, capabilities, slots } = opts;
  const fc = fitCards(hw)[0]!;
  const arch = archOf(facts)!;
  const file = sha256 ? { bytes, sha256 } : undefined;
  const fa = capabilities?.flashAttention ? ('on' as const) : undefined;
  const lib = libModel(fileName, bytes, facts, sha256);

  // 1. Setup walk: windowChoices
  const choices = windowChoices(lib, bytes, fc, undefined, hw, { ...(fa ? { flashAttention: fa } : {}), ...(slots ? { slots } : {}) });
  const walkChoice = choices.find((c) => c.tokens === ctx);
  const setupWalkFits = walkChoice?.fits ?? false;

  // 2. One-press card: windowLadder
  const ladder = windowLadder({ bytes, facts, card: fc, hw, ...(file ? { file } : {}), ...(fa ? { flashAttention: fa } : {}), ...(slots ? { slots } : {}) });
  const pressChoice = ladder.options.find((c) => c.tokens === ctx);
  const onePressFits = pressChoice?.fits ?? false;

  // 3. Find a model on Hugging Face: openView (passes capabilities through planFlashAttention)
  const listing: HubListing = {
    repo, revision: 'main', sha: SHA, gated: false, licence: 'apache-2.0', truncated: false, skipped: 0,
    stated: { contextTokens: facts.contextLength ?? ctx, ...(facts.parameters !== null ? { parameters: facts.parameters } : {}), ...(facts.architecture ? { architecture: facts.architecture } : {}) },
    files: [{ path: fileName, bytes, sha256: sha256 ?? H }],
  };
  const opened = openView({ listing, header: { file: fileName, facts, readBytes: 1024 * 1024 }, hardware: hw, ...(capabilities !== undefined ? { capabilities } : {}) });
  const hubFits = (opened.choices[0]?.window ?? 0) >= ctx;

  // 4. Library panel: libraryFit (LocalModelLibrary.tsx production caller -> modelFit)
  const lf = slots && slots !== 4
    ? modelFit({ bytes, sha256: sha256 ?? null, quantization: facts.quantization, architecture: facts.architecture, hybrid: facts.hybrid ?? null, arch, contextLength: facts.contextLength }, hw, { contextTokens: ctx, ...(fa ? { flashAttention: fa } : {}), slots })
    : libraryFit(lib, hw, ctx, { ...(capabilities !== undefined ? { capabilities } : {}) });
  const libraryFits = typeof lf !== 'string' && lf.verdict === 'one-card';

  // 5. Benchmarks table: queryCompatibilityTable (production caller -> evaluateCompatibility)
  const intelModel: IntelModel = {
    id: 'test-model', name: facts.name ?? fileName, kind: 'text',
    source: { kind: 'huggingface', repo, revision: SHA },
    architecture: facts.architecture ?? undefined,
    nativeContextTokens: facts.contextLength ?? ctx,
    quantization: facts.quantization ?? undefined,
    downloadBytes: bytes,
    fileSet: [{ path: fileName, role: 'model', bytes, ...(sha256 ? { sha256 } : {}) }],
    arch,
  };
  const tableRows = queryCompatibilityTable(
    { models: [intelModel], benchmarks: [] },
    hw,
    { view: 'my-hardware', gpuId: fc.id, minContextTokens: ctx, ...(capabilities !== undefined ? { capabilities } : {}), ...(slots ? { slots } : {}) },
  );
  const benchStatus = tableRows[0]?.status ?? evaluateCompatibility({ model: intelModel, contextTokens: ctx, gpuId: fc.id, ...(fa ? { flashAttention: fa } : {}), ...(slots ? { slots } : {}) }, hw, []).status;
  const benchTableFits = ['verified-working', 'benchmark-available', 'reported-working', 'estimated-compatible'].includes(benchStatus);

  // 6. Model Intelligence: analyzeHuggingFaceRepo
  const inspection: HfRepoInspection = {
    repo, sha: SHA, pipelineTag: 'text-generation', libraryName: 'gguf', licence: 'apache-2.0',
    siblings: [{ path: fileName, bytes, ...(sha256 ? { sha256 } : {}) }],
    ggufHeader: facts,
  };
  const intel = analyzeHuggingFaceRepo(inspection, hw, [], {
    gpuId: fc.id, requestedContextTokens: ctx, contextWindows: [ctx],
    ...(capabilities !== undefined ? { capabilities } : {}), ...(slots ? { concurrentRequests: slots } : {}),
  });
  const intelAt = intel.contextAssessments.find((c) => c.contextTokens === ctx);
  const modelIntelFits = intelAt?.hardwareFit === 'gpu-resident';

  // 7. The model page of Find a model ("Can it run here?", 2026-11-25 merge): its run plan, judged as openView judges
  // (capabilities through planFlashAttention, the verified single file, the resolved slots), at this window and by default
  const pageAt = runPlan({ open: opened, header: { file: fileName, facts, readBytes: 1024 * 1024 }, hardware: hw, catalog: null, options: { window: ctx }, ...(capabilities !== undefined ? { capabilities } : {}) });
  const pageChoice = pageAt.ladder?.options.find((c) => c.tokens === ctx);
  const modelPageFits = pageChoice?.fits ?? false;
  const pageDefault = runPlan({ open: opened, header: { file: fileName, facts, readBytes: 1024 * 1024 }, hardware: hw, catalog: null, options: {}, ...(capabilities !== undefined ? { capabilities } : {}) });

  // the verdict state each screen shows at this window: fits, tight ("tight, may spill") or no; the hub shows only the
  // window it picks, never a tight one, so it is compared by its pick (hubPick)
  const state = (fits: boolean, tight: boolean | undefined) => (fits ? (tight ? 'tight' : 'fits') : 'no');
  const evaluation = tableRows[0]?.evaluation;
  const states = {
    setupWalk: state(setupWalkFits, walkChoice?.tight),
    onePress: state(onePressFits, pressChoice?.tight),
    library: state(libraryFits, typeof lf !== 'string' ? lf.tight : undefined),
    benchTable: state(benchTableFits, evaluation?.tight),
    modelIntel: state(modelIntelFits, intelAt?.tight),
    modelPage: state(modelPageFits, pageChoice?.tight),
  };
  return { setupWalkFits, onePressFits, hubFits, libraryFits, benchTableFits, modelIntelFits, modelPageFits, lf, intel, states, hubPick: opened.choices[0]?.window ?? null, ladderChosen: ladder.chosen, pageDefault, pageAt };
}

describe('All six estimator consumers agree', () => {
  const Q9 = () => parseFixture([
    ['general.architecture', 'str', 'qwen35'], ['general.name', 'str', 'Qwen3.5 9B'], ['general.file_type', 'u32', 15],
    ['qwen35.context_length', 'u32', 262144], ['qwen35.block_count', 'u32', 32], ['qwen35.full_attention_interval', 'u32', 4],
    ['qwen35.attention.head_count', 'u32', 16], ['qwen35.attention.head_count_kv', 'u32', 4],
    ['qwen35.attention.key_length', 'u32', 256], ['qwen35.attention.value_length', 'u32', 256],
  ]);
  const LLAMA = () => parseFixture([
    ['general.architecture', 'str', 'llama'], ['general.name', 'str', 'Llama 3.1 8B'], ['general.file_type', 'u32', 15],
    ['llama.context_length', 'u32', 131072], ['llama.block_count', 'u32', 32], ['llama.attention.head_count', 'u32', 32],
    ['llama.attention.head_count_kv', 'u32', 8], ['llama.attention.key_length', 'u32', 128], ['llama.attention.value_length', 'u32', 128],
  ]);
  const ALL = (s: string) => ({ setupWalk: s, onePress: s, library: s, benchTable: s, modelIntel: s, modelPage: s });
  /** The fits of every consumer that judges this window directly (the hub is compared by its pick). */
  const fitsOf = (r: ReturnType<typeof runAllSix>) => ({ setupWalkFits: r.setupWalkFits, onePressFits: r.onePressFits, libraryFits: r.libraryFits, benchTableFits: r.benchTableFits, modelIntelFits: r.modelIntelFits, modelPageFits: r.modelPageFits });

  it('tight, may spill (the owner, 2026-11-24): every screen shows the same state on the reserve case, and none picks the tight window by itself', () => {
    // Qwen3.5 9B @ 128K on the 4080 driving a display, 12.0 GiB free, no hash: 12.0 - 1.0 - 1.2 - 0.25 window term = 9.55 GiB
    // room for 9.29 GiB -> 0.26 GiB left, under the 0.5 GiB error: tight everywhere
    const rtx12 = makeHw(makeGpu('nv-2702', 'NVIDIA GeForce RTX 4080 SUPER', 'nvidia', '2702', 16376 * MIB, Math.round(12.0 * GIB), true));
    const tight = runAllSix({ repo: 'unsloth/Qwen3.5-9B-GGUF', fileName: 'Qwen3.5-9B-Q4_K_M.gguf', bytes: 5680522464, facts: Q9(), hw: rtx12, ctx: 131072, capabilities: CAPABLE_FA });
    expect(tight.states).toEqual(ALL('tight'));
    // the hub and the ladder default pick the largest plain fit (65,536), never the tight 131,072
    expect(tight.hubPick).toBe(65536);
    expect(tight.ladderChosen).toBe(65536);
    // the model page agrees: its default window is the plain fit, never the tight one, and the tight window is labelled
    expect(tight.pageDefault.window).toBe(65536);
    expect(tight.pageDefault.needsChoice).toBe(false);
    expect(tight.pageAt.ladder?.options.find((o) => o.tokens === 131072)?.tight).toBe(true);
    expect(tight.pageAt.flashAttention).toBe('on');
    expect(typeof tight.lf !== 'string' && tight.lf.headline).toMatch(/^Tight, may spill/);
    // the same model and window on the AMD display card (no reserve, no window term): a plain fit everywhere
    const amd12 = makeHw(makeGpu('amd-7551', 'AMD Radeon AI PRO R9700', 'amd', '7551', 32624 * MIB, Math.round(12.0 * GIB), true));
    expect(runAllSix({ repo: 'unsloth/Qwen3.5-9B-GGUF', fileName: 'Qwen3.5-9B-Q4_K_M.gguf', bytes: 5680522464, facts: Q9(), hw: amd12, ctx: 131072, capabilities: CAPABLE_FA }).states).toEqual(ALL('fits'));
  });

  it('nothing fits, not even 4,096 (MG1, 2026-11-25): every screen says no, and the model page\'s default is one-click\'s own blocked window, never handed to a start', () => {
    // Llama 3.1 8B (4.58 GiB) on the 4080 driving a display with 5.0 GiB free: no window down to 4,096 fits, not even tightly
    const rtx5 = makeHw(makeGpu('nv-2702', 'NVIDIA GeForce RTX 4080 SUPER', 'nvidia', '2702', 16376 * MIB, Math.round(5.0 * GIB), true));
    const none = runAllSix({ repo: 'bartowski/Meta-Llama-3.1-8B-Instruct-GGUF', fileName: 'Llama-3.1-8B-Instruct-Q4_K_M.gguf', bytes: 4920739200, facts: LLAMA(), hw: rtx5, ctx: 4096, capabilities: CAPABLE_FA });
    expect(none.states).toEqual(ALL('no'));
    // one-click's own ladder for this file (hubSubject: step-down, planned flash attention): every window known, none fits
    const oneClick = windowLadder({ bytes: 4920739200, facts: LLAMA(), card: fitCards(rtx5)[0]!, hw: rtx5, flashAttention: 'on', stepDown: true });
    expect([oneClick.fits, oneClick.needsChoice, oneClick.chosen]).toEqual([false, undefined, 4096]);
    expect(oneClick.options.every((o) => o.known && !o.fits)).toBe(true);
    // the page judges the same ladder: it shows the window one-click would name, and blocks the press there as one-click does
    expect(none.pageDefault.ladder?.options.map((o) => [o.tokens, o.fits, o.known])).toEqual(oneClick.options.map((o) => [o.tokens, o.fits, o.known]));
    expect([none.pageDefault.window, none.pageDefault.needsChoice, none.pageDefault.launchWindow, none.pageDefault.launchBlock]).toEqual([oneClick.chosen, false, null, { kind: 'none', window: oneClick.chosen }]);
    // a window chosen on the page that reads "does not fit" is never handed over either
    expect([none.pageAt.launchWindow, none.pageAt.launchBlock]).toEqual([null, { kind: 'asked', window: 4096 }]);
  });

  it('W1: a 14 GiB file on the 4080 with 14 GiB free: every screen says no at 4,096, and the page states the need as its ladder judged it, never as fitting', () => {
    const rtx14 = makeHw(makeGpu('nv-2702', 'NVIDIA GeForce RTX 4080 SUPER', 'nvidia', '2702', 16 * GIB, 14 * GIB));
    const big = runAllSix({ repo: 'someone/Big-GGUF', fileName: 'Big-Q4_K_M.gguf', bytes: 14 * GIB, facts: LLAMA(), hw: rtx14, ctx: 4096, capabilities: CAPABLE_FA });
    expect(big.states).toEqual(ALL('no'));
    const row = big.pageDefault.ladder!.options.find((o) => o.tokens === 4096)!;
    const facts = roomFacts(row, big.pageDefault.card!)!;
    // the page's figures are the estimator's: the fit's need, and the room cardRoomFor leaves after that fit's margin
    expect(facts).toMatchObject({ tokens: 4096, needBytes: row.fit.needBytes, roomBytes: cardRoomFor(big.pageDefault.card!, row.fit.marginBytes), marginBytes: GIB, reserveBytes: 0 });
    expect(facts.needBytes).toBeGreaterThan(facts.roomBytes);
    expect(failureWhy('insufficient-memory', { room: facts })).toMatch(/^At 4,096 tokens it needs about 14\.\d GiB, more than the 13\.0 GiB your card has room for \(14 GiB free, less 1 GiB kept spare\)\.$/);
    expect([big.pageDefault.launchWindow, big.pageDefault.launchBlock]).toEqual([null, { kind: 'none', window: 4096 }]);
  });

  it('capabilities read against unread: the measured -fa on hold speaks on every screen only when the build\'s help is read', () => {
    const llamaSha = 'b3bdbf23b47d7e6bb791c99b206deb169cd5a96362a9e3399028df2faacdc506';
    const rtx = makeHw(makeGpu('nv-2702', 'NVIDIA GeForce RTX 4080 SUPER', 'nvidia', '2702', 16376 * MIB, Math.round(11.263 * GIB), true));
    // help read (flash attention planned on): A3-llama31-8b-32k held here -> a plain fit (measured) on every screen, and R3 drops TIGHT_WORDS from modelFit's lines
    const read = runAllSix({ repo: 'bartowski/Meta-Llama-3.1-8B-Instruct-GGUF', fileName: 'Llama-3.1-8B-Instruct-Q4_K_M.gguf', bytes: 4920739200, facts: LLAMA(), hw: rtx, ctx: 32768, sha256: llamaSha, capabilities: CAPABLE_FA });
    expect(read.states).toEqual(ALL('fits'));
    expect(typeof read.lf !== 'string' && read.lf.lines).not.toContain(TIGHT_WORDS);
    // help unread (flash attention left to the build): no -fa on run matches; the estimate leaves 0.42 GiB -> tight everywhere
    const unread = runAllSix({ repo: 'bartowski/Meta-Llama-3.1-8B-Instruct-GGUF', fileName: 'Llama-3.1-8B-Instruct-Q4_K_M.gguf', bytes: 4920739200, facts: LLAMA(), hw: rtx, ctx: 32768, sha256: llamaSha, capabilities: null });
    expect(unread.states).toEqual(ALL('tight'));
    // the model page plans flash attention the same way: on with the help read, left to the build when unread
    expect([read.pageAt.flashAttention, unread.pageAt.flashAttention]).toEqual(['on', undefined]);
    expect(typeof unread.lf !== 'string' && unread.lf.lines).toContain(TIGHT_WORDS);
  });

  it('2.2 GiB kept back on the NVIDIA display card (margin + 1.2 GiB reserve, caution shown); measured 4080 runs speak for their exact file across all six', () => {
    const q9Facts = parseFixture([
      ['general.architecture', 'str', 'qwen35'], ['general.name', 'str', 'Qwen3.5 9B'], ['general.file_type', 'u32', 15],
      ['qwen35.context_length', 'u32', 262144], ['qwen35.block_count', 'u32', 32], ['qwen35.full_attention_interval', 'u32', 4],
      ['qwen35.attention.head_count', 'u32', 16], ['qwen35.attention.head_count_kv', 'u32', 4],
      ['qwen35.attention.key_length', 'u32', 256], ['qwen35.attention.value_length', 'u32', 256],
    ]);
    const q9Bytes = 5680522464; // 5.29 GiB
    const q9Sha = '03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8';
    const rtxDisplay = makeHw(makeGpu('nv-2702', 'NVIDIA GeForce RTX 4080 SUPER', 'nvidia', '2702', 16376 * MIB, Math.round(11.263 * GIB), true));

    // Without hash (unmeasured file): 5.29 + 4.00 KV + 0.25 window term + 1.0 margin + 1.2 reserve = 11.74 GiB > 11.263 -> ALL SIX refuse 128K
    const unmeasured = runAllSix({ repo: 'unsloth/Qwen3.5-9B-GGUF', fileName: 'Qwen3.5-9B-Q4_K_M.gguf', bytes: q9Bytes, facts: q9Facts, hw: rtxDisplay, ctx: 131072, capabilities: CAPABLE_FA });
    expect({ setupWalkFits: unmeasured.setupWalkFits, onePressFits: unmeasured.onePressFits, hubFits: unmeasured.hubFits, libraryFits: unmeasured.libraryFits, benchTableFits: unmeasured.benchTableFits, modelIntelFits: unmeasured.modelIntelFits })
      .toEqual({ setupWalkFits: false, onePressFits: false, hubFits: false, libraryFits: false, benchTableFits: false, modelIntelFits: false });
    expect(typeof unmeasured.lf !== 'string' && unmeasured.lf.basedOn).toContain(DISPLAY_CARD_CAUTION);
    expect(typeof unmeasured.lf !== 'string' && unmeasured.lf.basedOn).toContain(WINDOWS_DISPLAY_RESERVE_CAVEAT);
    expect(unmeasured.intel.caveats).toContain(DISPLAY_CARD_CAUTION);
    expect(unmeasured.intel.caveats).toContain(WINDOWS_DISPLAY_RESERVE_CAVEAT);
    // ... and ALL SIX accept it as a plain fit at 12.5 GiB free (12.5 - 2.2 - 0.25 window term = 10.05 GiB room for 9.29 GiB,
    // 0.76 GiB to spare, beyond the 0.5 GiB "tight" band)
    const rtx12 = makeHw(makeGpu('nv-2702', 'NVIDIA GeForce RTX 4080 SUPER', 'nvidia', '2702', 16376 * MIB, Math.round(12.5 * GIB), true));
    const unmeasured12 = runAllSix({ repo: 'unsloth/Qwen3.5-9B-GGUF', fileName: 'Qwen3.5-9B-Q4_K_M.gguf', bytes: q9Bytes, facts: q9Facts, hw: rtx12, ctx: 131072, capabilities: CAPABLE_FA });
    expect({ setupWalkFits: unmeasured12.setupWalkFits, onePressFits: unmeasured12.onePressFits, hubFits: unmeasured12.hubFits, libraryFits: unmeasured12.libraryFits, benchTableFits: unmeasured12.benchTableFits, modelIntelFits: unmeasured12.modelIntelFits })
      .toEqual({ setupWalkFits: true, onePressFits: true, hubFits: true, libraryFits: true, benchTableFits: true, modelIntelFits: true });

    // With verified SHA-256 on the measured 4080 SUPER: A3-q35-9b-128k spill blocks ALL SIX at 11.263 GiB (and 12.2 GiB < 12.483 GiB)
    const measuredSpill = runAllSix({ repo: 'unsloth/Qwen3.5-9B-GGUF', fileName: 'Qwen3.5-9B-Q4_K_M.gguf', bytes: q9Bytes, facts: q9Facts, hw: rtxDisplay, ctx: 131072, sha256: q9Sha, capabilities: CAPABLE_FA });
    // the model page passes the verified single file's hash too, so the measured spill speaks there as well
    expect(fitsOf(measuredSpill).modelPageFits).toBe(false);
    expect(fitsOf(unmeasured12).modelPageFits).toBe(true);
    expect({ setupWalkFits: measuredSpill.setupWalkFits, onePressFits: measuredSpill.onePressFits, hubFits: measuredSpill.hubFits, libraryFits: measuredSpill.libraryFits, benchTableFits: measuredSpill.benchTableFits, modelIntelFits: measuredSpill.modelIntelFits })
      .toEqual({ setupWalkFits: false, onePressFits: false, hubFits: false, libraryFits: false, benchTableFits: false, modelIntelFits: false });

    // At 12.6 GiB (>= 12.483 GiB L9 clear threshold, and A3c-q35-9b-128k held at 12.564 GiB): ALL SIX accept 128K again
    const rtxClear = makeHw(makeGpu('nv-2702', 'NVIDIA GeForce RTX 4080 SUPER', 'nvidia', '2702', 16376 * MIB, Math.round(12.6 * GIB), true));
    const cleared = runAllSix({ repo: 'unsloth/Qwen3.5-9B-GGUF', fileName: 'Qwen3.5-9B-Q4_K_M.gguf', bytes: q9Bytes, facts: q9Facts, hw: rtxClear, ctx: 131072, sha256: q9Sha, capabilities: CAPABLE_FA });
    expect(cleared.modelPageFits).toBe(true);
    expect(unmeasured.modelPageFits).toBe(false);
    expect({ setupWalkFits: cleared.setupWalkFits, onePressFits: cleared.onePressFits, hubFits: cleared.hubFits, libraryFits: cleared.libraryFits, benchTableFits: cleared.benchTableFits, modelIntelFits: cleared.modelIntelFits })
      .toEqual({ setupWalkFits: true, onePressFits: true, hubFits: true, libraryFits: true, benchTableFits: true, modelIntelFits: true });
  });

  it('P2 production-style measured hold: A2a-qwen35-4b-256k at 11.53 GiB on busy R9700 (1 slot) wins across all six callers', () => {
    // Analytically 2.553 + 8.000 + 1.000 = 11.553 GiB > 11.53 GiB (refused without the hold!),
    // while A2a-qwen35-4b-256k held at 11.625 GiB (within 0.1 GiB tolerance -> wins with verified SHA-256 + -fa on + 1 slot).
    const q4Facts = parseFixture([
      ['general.architecture', 'str', 'qwen35'], ['general.name', 'str', 'Qwen3.5 4B'], ['general.file_type', 'u32', 15],
      ['qwen35.context_length', 'u32', 262144], ['qwen35.block_count', 'u32', 32], ['qwen35.full_attention_interval', 'u32', 4],
      ['qwen35.attention.head_count', 'u32', 16], ['qwen35.attention.head_count_kv', 'u32', 4],
      ['qwen35.attention.key_length', 'u32', 256], ['qwen35.attention.value_length', 'u32', 256],
    ]);
    const q4Bytes = 2740937888;
    const q4Sha = '00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4';
    const busyR9700 = makeHw(makeGpu('amd-7551', 'AMD Radeon AI PRO R9700', 'amd', '7551', 32624 * MIB, Math.round(11.53 * GIB), false));

    // Without hash: ALL SIX refuse 256K (11.553 > 11.53)
    const noHash = runAllSix({ repo: 'unsloth/Qwen3.5-4B-GGUF', fileName: 'Qwen3.5-4B-Q4_K_M.gguf', bytes: q4Bytes, facts: q4Facts, hw: busyR9700, ctx: 262144, capabilities: CAPABLE_FA, slots: 1 });
    expect({ setupWalkFits: noHash.setupWalkFits, onePressFits: noHash.onePressFits, hubFits: noHash.hubFits, libraryFits: noHash.libraryFits, benchTableFits: noHash.benchTableFits, modelIntelFits: noHash.modelIntelFits })
      .toEqual({ setupWalkFits: false, onePressFits: false, hubFits: false, libraryFits: false, benchTableFits: false, modelIntelFits: false });
    expect(typeof noHash.lf !== 'string' && noHash.lf.basedOn.some((l) => /no verified file hash/i.test(l))).toBe(true);

    // With verified SHA-256 + capable build (-fa on) + 1 slot: ALL FIVE 1-slot callers accept via A2a-qwen35-4b-256k (openView uses 4 slots -> M5 blocks 1-slot hybrid hold!)
    const withHash1Slot = runAllSix({ repo: 'unsloth/Qwen3.5-4B-GGUF', fileName: 'Qwen3.5-4B-Q4_K_M.gguf', bytes: q4Bytes, facts: q4Facts, hw: busyR9700, ctx: 262144, sha256: q4Sha, capabilities: CAPABLE_FA, slots: 1 });
    expect({ setupWalkFits: withHash1Slot.setupWalkFits, onePressFits: withHash1Slot.onePressFits, libraryFits: withHash1Slot.libraryFits, benchTableFits: withHash1Slot.benchTableFits, modelIntelFits: withHash1Slot.modelIntelFits })
      .toEqual({ setupWalkFits: true, onePressFits: true, libraryFits: true, benchTableFits: true, modelIntelFits: true });
    // And with default 4 slots (M5: 1-slot hybrid hold rejected for 4-slot launch): ALL SIX agree false
    const withHash4Slots = runAllSix({ repo: 'unsloth/Qwen3.5-4B-GGUF', fileName: 'Qwen3.5-4B-Q4_K_M.gguf', bytes: q4Bytes, facts: q4Facts, hw: busyR9700, ctx: 262144, sha256: q4Sha, capabilities: CAPABLE_FA });
    expect({ setupWalkFits: withHash4Slots.setupWalkFits, onePressFits: withHash4Slots.onePressFits, hubFits: withHash4Slots.hubFits, libraryFits: withHash4Slots.libraryFits, benchTableFits: withHash4Slots.benchTableFits, modelIntelFits: withHash4Slots.modelIntelFits })
      .toEqual({ setupWalkFits: false, onePressFits: false, hubFits: false, libraryFits: false, benchTableFits: false, modelIntelFits: false });
  });

  it('P2 production-style measured hold (dense 4-slot): A3-llama31-8b-32k at 11.20 GiB on 4080 wins across all six callers', () => {
    const llamaFacts = parseFixture([
      ['general.architecture', 'str', 'llama'], ['general.name', 'str', 'Llama 3.1 8B'], ['general.file_type', 'u32', 15],
      ['llama.context_length', 'u32', 131072], ['llama.block_count', 'u32', 32], ['llama.attention.head_count', 'u32', 32],
      ['llama.attention.head_count_kv', 'u32', 8], ['llama.attention.key_length', 'u32', 128], ['llama.attention.value_length', 'u32', 128],
    ]);
    const llamaBytes = 4920739200;
    const llamaSha = 'b3bdbf23b47d7e6bb791c99b206deb169cd5a96362a9e3399028df2faacdc506';
    const rtxMeasured = makeHw(makeGpu('nv-2702', 'NVIDIA GeForce RTX 4080 SUPER', 'nvidia', '2702', 16376 * MIB, Math.round(11.263 * GIB), true));
    // At 32K: ALL SIX accept; at 64K: ALL SIX reject via A3-llama31-8b-64k spill
    const at32 = runAllSix({ repo: 'bartowski/Meta-Llama-3.1-8B-Instruct-GGUF', fileName: 'Llama-3.1-8B-Instruct-Q4_K_M.gguf', bytes: llamaBytes, facts: llamaFacts, hw: rtxMeasured, ctx: 32768, sha256: llamaSha, capabilities: CAPABLE_FA });
    expect({ setupWalkFits: at32.setupWalkFits, onePressFits: at32.onePressFits, hubFits: at32.hubFits, libraryFits: at32.libraryFits, benchTableFits: at32.benchTableFits, modelIntelFits: at32.modelIntelFits })
      .toEqual({ setupWalkFits: true, onePressFits: true, hubFits: true, libraryFits: true, benchTableFits: true, modelIntelFits: true });
    const at64 = runAllSix({ repo: 'bartowski/Meta-Llama-3.1-8B-Instruct-GGUF', fileName: 'Llama-3.1-8B-Instruct-Q4_K_M.gguf', bytes: llamaBytes, facts: llamaFacts, hw: rtxMeasured, ctx: 65536, sha256: llamaSha, capabilities: CAPABLE_FA });
    expect({ setupWalkFits: at64.setupWalkFits, onePressFits: at64.onePressFits, hubFits: at64.hubFits, libraryFits: at64.libraryFits, benchTableFits: at64.benchTableFits, modelIntelFits: at64.modelIntelFits })
      .toEqual({ setupWalkFits: false, onePressFits: false, hubFits: false, libraryFits: false, benchTableFits: false, modelIntelFits: false });
  });

  it('sliding-window KV + 4-slot scaling: all six accept Gemma 4 26B A4B @ 256K on R9700 and enforce 4-slot SWA cost', () => {
    const gemma4Facts = parseFixture([
      ['general.architecture', 'str', 'gemma4'], ['general.name', 'str', 'Gemma 4 26B A4B'], ['general.file_type', 'u32', 17],
      ['gemma4.context_length', 'u32', 262144], ['gemma4.block_count', 'u32', 30], ['gemma4.attention.head_count', 'u32', 16],
      ['gemma4.attention.head_count_kv', 'u32[]', Array.from({ length: 30 }, (_, i) => (i + 1) % 6 === 0 ? 2 : 8)],
      ['gemma4.attention.key_length', 'u32', 512], ['gemma4.attention.value_length', 'u32', 512],
      ['gemma4.attention.key_length_swa', 'u32', 256], ['gemma4.attention.value_length_swa', 'u32', 256],
      ['gemma4.attention.sliding_window', 'u32', 1024], ['gemma4.attention.shared_kv_layers', 'u32', 0],
      ['gemma4.attention.sliding_window_pattern', 'bool[]', Array.from({ length: 30 }, (_, i) => (i + 1) % 6 !== 0)],
    ]);
    const r9700Empty = makeHw(makeGpu('amd-7551', 'AMD Radeon AI PRO R9700', 'amd', '7551', 32624 * MIB, 32624 * MIB - Math.round(0.59 * GIB), false));
    const emptyRes = runAllSix({ repo: 'unsloth/gemma-4-26B-A4B-it-GGUF', fileName: 'gemma-4-26B-A4B-it-UD-Q5_K_M.gguf', bytes: 17911033984, facts: gemma4Facts, hw: r9700Empty, ctx: 262144 });
    expect({ setupWalkFits: emptyRes.setupWalkFits, onePressFits: emptyRes.onePressFits, hubFits: emptyRes.hubFits, libraryFits: emptyRes.libraryFits, benchTableFits: emptyRes.benchTableFits, modelIntelFits: emptyRes.modelIntelFits })
      .toEqual({ setupWalkFits: true, onePressFits: true, hubFits: true, libraryFits: true, benchTableFits: true, modelIntelFits: true });

    // N2: With default 4 slots, Gemma 4 26B (16.68 GiB) @ 256K needs 23.56 GiB -> 23.2 GiB rejected, 24.0 GiB accepted across all six
    const r9700Tight = makeHw(makeGpu('amd-7551', 'AMD Radeon AI PRO R9700', 'amd', '7551', 32624 * MIB, Math.round(23.2 * GIB), false));
    const tightRes = runAllSix({ repo: 'unsloth/gemma-4-26B-A4B-it-GGUF', fileName: 'gemma-4-26B-A4B-it-UD-Q5_K_M.gguf', bytes: 17911033984, facts: gemma4Facts, hw: r9700Tight, ctx: 262144 });
    expect({ setupWalkFits: tightRes.setupWalkFits, onePressFits: tightRes.onePressFits, hubFits: tightRes.hubFits, libraryFits: tightRes.libraryFits, benchTableFits: tightRes.benchTableFits, modelIntelFits: tightRes.modelIntelFits })
      .toEqual({ setupWalkFits: false, onePressFits: false, hubFits: false, libraryFits: false, benchTableFits: false, modelIntelFits: false });
    const r9700Roomy = makeHw(makeGpu('amd-7551', 'AMD Radeon AI PRO R9700', 'amd', '7551', 32624 * MIB, Math.round(24.0 * GIB), false));
    const roomyRes = runAllSix({ repo: 'unsloth/gemma-4-26B-A4B-it-GGUF', fileName: 'gemma-4-26B-A4B-it-UD-Q5_K_M.gguf', bytes: 17911033984, facts: gemma4Facts, hw: r9700Roomy, ctx: 262144 });
    expect({ setupWalkFits: roomyRes.setupWalkFits, onePressFits: roomyRes.onePressFits, hubFits: roomyRes.hubFits, libraryFits: roomyRes.libraryFits, benchTableFits: roomyRes.benchTableFits, modelIntelFits: roomyRes.modelIntelFits })
      .toEqual({ setupWalkFits: true, onePressFits: true, hubFits: true, libraryFits: true, benchTableFits: true, modelIntelFits: true });
  });

  it('unread free memory keeps 3.0 GiB fallback (no 4.5 GiB assumption); known headless cards keep 0 across all six', () => {
    const denseFacts = parseFixture([
      ['general.architecture', 'str', 'llama'], ['general.name', 'str', 'Dense 11B'], ['general.file_type', 'u32', 15],
      ['llama.context_length', 'u32', 131072], ['llama.block_count', 'u32', 32], ['llama.attention.head_count', 'u32', 32],
      ['llama.attention.head_count_kv', 'u32', 8], ['llama.attention.key_length', 'u32', 128], ['llama.attention.value_length', 'u32', 128],
    ]);
    // 16 GiB display card with unread free memory: 3.0 GiB fallback + 1.0 GiB margin = 12.0 GiB room -> 11.0 GiB accepted across all 6
    const winDisplayUnread = makeHw(makeGpu('amd-1', 'AMD Radeon RX 7800 XT', 'amd', '747e', 16 * GIB, null, true), 'win32');
    const dispRes = runAllSix({ repo: 'org/Dense-11B-GGUF', fileName: 'Dense-11B-Q4_K_M.gguf', bytes: 7 * GIB, facts: denseFacts, hw: winDisplayUnread, ctx: 32768 });
    expect({ setupWalkFits: dispRes.setupWalkFits, onePressFits: dispRes.onePressFits, hubFits: dispRes.hubFits, libraryFits: dispRes.libraryFits, benchTableFits: dispRes.benchTableFits, modelIntelFits: dispRes.modelIntelFits })
      .toEqual({ setupWalkFits: true, onePressFits: true, hubFits: true, libraryFits: true, benchTableFits: true, modelIntelFits: true });
    // 16 GiB headless card with unread free memory: 0 desktop + 1.0 GiB margin = 15.0 GiB room -> 13.0 GiB accepted across all 6
    const headlessUnread = makeHw(makeGpu('amd-1', 'AMD Radeon RX 7800 XT', 'amd', '747e', 16 * GIB, null, false), 'win32');
    const headRes = runAllSix({ repo: 'org/Dense-11B-GGUF', fileName: 'Dense-11B-Q4_K_M.gguf', bytes: 9 * GIB, facts: denseFacts, hw: headlessUnread, ctx: 32768 });
    expect({ setupWalkFits: headRes.setupWalkFits, onePressFits: headRes.onePressFits, hubFits: headRes.hubFits, libraryFits: headRes.libraryFits, benchTableFits: headRes.benchTableFits, modelIntelFits: headRes.modelIntelFits })
      .toEqual({ setupWalkFits: true, onePressFits: true, hubFits: true, libraryFits: true, benchTableFits: true, modelIntelFits: true });
  });
});
