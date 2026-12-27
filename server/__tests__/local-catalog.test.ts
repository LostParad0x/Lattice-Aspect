import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import { testApp, call, tmpDir, NO_PAGE_KEY } from './helpers.js';
import { LocalCatalog, CATALOG_MAX_BYTES } from '../local/catalog.js';
import { SHIPPED_CATALOG } from '../local/catalog-shipped.js';
import { localCatalog, localHardware } from '../local/routes.js';
import { HardwareProfiler } from '../local/hardware.js';
import { bestRunFor, judgeCatalog, linkCatalog, measuredRuns, reportedRuns, runHeadline, validateCatalogFile } from '../../shared/local-catalog.js';
import { catalogSet } from '../../shared/local-hub.js';
import type { HardwareProfile } from '../../shared/local-hardware.js';

/** The local models catalog as the service reads it (cockpit plan C1, 2026-11-21): the shipped entries, the user's own files
 * in a temporary data folder, and GET /api/local/catalog. No hardware is read: the reading is a stand-in. */

const GIB = 1024 ** 3;
const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch { /* left for the OS */ } }
});
const dataDir = () => { const d = tmpDir('aos-catalog-'); dirs.push(d); return d; };
const catalogDir = (data: string) => { const d = path.join(data, 'local-catalog'); fs.mkdirSync(d, { recursive: true }); return d; };

const MODEL = { id: 'qwen-small', name: 'Qwen small', kind: 'text', source: { kind: 'huggingface', repo: 'someone/qwen-small-GGUF', revision: 'b'.repeat(40) }, files: [{ path: 'qwen-small-Q4_K_M.gguf', role: 'model', bytes: 5 * GIB }] };
const PROFILE = { id: 'qwen-small-vulkan', name: 'Qwen small on Vulkan', engine: 'llama-cpp-vulkan', model: 'qwen-small', settings: { contextTokens: 32768 } };
const HARDWARE: HardwareProfile = {
  at: '2026-11-21T10:00:00.000Z', tookMs: 1, platform: 'win32', left: [], routes: [], sources: [], notes: [],
  gpus: [{ id: '1002-7551-0', name: 'AMD Radeon AI PRO R9700', vendor: 'amd', vendorId: '1002', deviceId: '7551', driver: null, integrated: { value: false, source: 'name' }, dedicatedTotalBytes: { value: 31.7 * GIB, source: 'dxgi-registry' }, dedicatedUsedBytes: { value: null, source: 'none' }, dedicatedFreeBytes: { value: null, source: 'none' } }],
  memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 30 * GIB, source: 'node-os' } },
};
/** The owner's PC as a stand-in: the R9700 and the RTX 4080 SUPER (16,376 MiB, as such a card reports). */
const BOTH_CARDS: HardwareProfile = { ...HARDWARE, gpus: [HARDWARE.gpus[0]!, { ...HARDWARE.gpus[0]!, id: '10de-2702-1', name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia', vendorId: '10de', deviceId: '2702', dedicatedTotalBytes: { value: 16376 * 1024 ** 2, source: 'nvidia-smi' } }] };
/** The shipped engines alone: the tests of the user's own files count only what those files give. */
const ENGINES_ONLY = { ...SHIPPED_CATALOG, models: [], profiles: [] };

describe('The shipped catalog', () => {
  it('validates with no problem: eight engines, six models, and seventeen profiles: the 32,768 ones and one per long window measured', () => {
    const r = validateCatalogFile(SHIPPED_CATALOG, 'shipped');
    expect(r.problems).toEqual([]);
    expect(r.catalog.engines.map((e) => e.id)).toEqual(['llama-cpp-vulkan', 'llama-cpp-cuda', 'llama-cpp-rocm', 'llama-cpp-winget', 'ollama', 'comfyui-portable-nvidia', 'comfyui-portable-amd', 'llama-cpp-rocm-container']);
    expect(r.catalog.models.map((m) => m.id)).toEqual(['qwen35-4b-q4km', 'qwen35-9b-q4km', 'gpt-oss-20b-q4km', 'qwen38-27b-q6k-qkv8', 'qwen36-35b-a3b-ud-q5km', 'gemma4-26b-a4b-ud-q5km']);
    // each model's own limit: the window the server gave when asked for its maximum (gpt-oss 20B's is 131,072)
    expect(r.catalog.models.map((m) => [m.id, m.contextTokens])).toEqual([['qwen35-4b-q4km', 262144], ['qwen35-9b-q4km', 262144], ['gpt-oss-20b-q4km', 131072], ['qwen38-27b-q6k-qkv8', 262144], ['qwen36-35b-a3b-ud-q5km', 262144], ['gemma4-26b-a4b-ud-q5km', 262144]]);
    expect(r.catalog.profiles.map((p) => [p.id, p.engine, p.model, p.settings.contextTokens])).toEqual([
      ['qwen35-4b-32k', 'llama-cpp-vulkan', 'qwen35-4b-q4km', 32768], ['qwen35-4b-131k', 'llama-cpp-vulkan', 'qwen35-4b-q4km', 131072], ['qwen35-4b-262k', 'llama-cpp-vulkan', 'qwen35-4b-q4km', 262144],
      ['qwen35-9b-32k', 'llama-cpp-vulkan', 'qwen35-9b-q4km', 32768], ['qwen35-9b-131k', 'llama-cpp-vulkan', 'qwen35-9b-q4km', 131072], ['qwen35-9b-262k', 'llama-cpp-vulkan', 'qwen35-9b-q4km', 262144],
      ['gpt-oss-20b-32k', 'llama-cpp-vulkan', 'gpt-oss-20b-q4km', 32768], ['gpt-oss-20b-131k', 'llama-cpp-vulkan', 'gpt-oss-20b-q4km', 131072], ['gpt-oss-20b-8k', 'llama-cpp-vulkan', 'gpt-oss-20b-q4km', 8192],
      ['qwen38-27b-mtp-32k', 'llama-cpp-vulkan', 'qwen38-27b-q6k-qkv8', 32768], ['qwen38-27b-mtp-131k', 'llama-cpp-vulkan', 'qwen38-27b-q6k-qkv8', 131072],
      ['qwen36-35b-a3b-32k', 'llama-cpp-vulkan', 'qwen36-35b-a3b-ud-q5km', 32768], ['qwen36-35b-a3b-131k', 'llama-cpp-vulkan', 'qwen36-35b-a3b-ud-q5km', 131072], ['qwen36-35b-a3b-262k', 'llama-cpp-vulkan', 'qwen36-35b-a3b-ud-q5km', 262144],
      ['gemma4-26b-a4b-32k', 'llama-cpp-vulkan', 'gemma4-26b-a4b-ud-q5km', 32768], ['gemma4-26b-a4b-131k', 'llama-cpp-vulkan', 'gemma4-26b-a4b-ud-q5km', 131072], ['gemma4-26b-a4b-262k', 'llama-cpp-vulkan', 'gemma4-26b-a4b-ud-q5km', 262144],
    ]);
    const linked = linkCatalog([{ origin: 'shipped', source: 'shipped', catalog: r.catalog }]);
    expect(linked.problems).toEqual([]);
    expect(linked.catalog.profiles).toHaveLength(17);
    expect(new LocalCatalog({ dataDir: dataDir() }).read().problems).toEqual([]);
  });

  it('holds the figures exactly as measured, each run on its card', () => {
    const r = validateCatalogFile(SHIPPED_CATALOG, 'shipped');
    const prof = (id: string) => r.catalog.profiles.find((p) => p.id === id)!;
    const model = (id: string) => r.catalog.models.find((m) => m.id === id)!;
    const four = measuredRuns(prof('qwen35-4b-32k'));
    expect(four.map((x) => [x.card, x.loadSeconds, x.vramGiB])).toEqual([[{ vendor: 'amd', deviceId: '7551' }, 3, 3.9], [{ vendor: 'nvidia', deviceId: '2702' }, 6.1, 3.7]]);
    expect(four[0]!.speeds).toEqual([{ promptTokens: 1617, decodeTokPerSec: 142.6 }, { promptTokens: 9558, prefillTokPerSec: 6464, decodeTokPerSec: 141.1 }]);
    expect(four[1]!.speeds).toEqual([{ promptTokens: 1617, decodeTokPerSec: 138.7 }, { promptTokens: 9558, prefillTokPerSec: 9477.2, decodeTokPerSec: 146.5 }]);
    expect(four[0]).toMatchObject({ at: '2026-11-22', by: 'Lattice Aspect\'s own measurement on the owner\'s PC', build: 'llama.cpp build 12395 (winget, Vulkan)', servedWindow: 32768, notes: ['A tool call came back correct.', 'The first request\'s prefill figure is warm-up and is left out.'] });
    expect(measuredRuns(prof('qwen35-9b-32k')).map((x) => x.speeds![1])).toEqual([{ promptTokens: 9558, prefillTokPerSec: 4016.8, decodeTokPerSec: 90.2 }, { promptTokens: 9558, prefillTokPerSec: 6034.6, decodeTokPerSec: 88.5 }]);
    expect(measuredRuns(prof('gpt-oss-20b-32k'))).toEqual([expect.objectContaining({ card: { vendor: 'amd', deviceId: '7551' }, loadSeconds: 7.6, vramGiB: 11.6, speeds: [{ promptTokens: 1615, decodeTokPerSec: 181.9 }, { promptTokens: 9556, prefillTokPerSec: 5643.5, decodeTokPerSec: 178.3 }] })]);
    expect(measuredRuns(prof('gpt-oss-20b-8k'))).toEqual([expect.objectContaining({ card: { vendor: 'nvidia', deviceId: '2702' }, loadSeconds: 7.5, vramGiB: 10.8, servedWindow: 8192, speeds: [{ promptTokens: 1615, decodeTokPerSec: 176.2 }] })]);
    const g2 = measuredRuns(prof('qwen38-27b-mtp-32k'));
    expect(g2).toEqual([expect.objectContaining({ at: '2026-11-21', by: 'Proof run G2 of the cockpit plan', loadSeconds: 18.1, vramGiB: 23.8, speeds: [{ promptTokens: 1617, prefillTokPerSec: 743.1, decodeTokPerSec: 50.1 }, { promptTokens: 9558, prefillTokPerSec: 790, decodeTokPerSec: 47.7 }] })]);
    expect(prof('qwen38-27b-mtp-32k').settings).toEqual({ contextTokens: 32768, gpuLayers: 999, concurrentRequests: 1, speculative: { method: 'mtp' } });
    expect(prof('gpt-oss-20b-8k').hardware).toEqual({ minVramGiB: 14 });
    // the long windows (2026-11-22): each run on its card, at the window the server gave, with its memory and speeds
    const AMD = { vendor: 'amd', deviceId: '7551' }, NV = { vendor: 'nvidia', deviceId: '2702' };
    const long = (id: string) => measuredRuns(prof(id)).map((x) => [x.card, x.at, x.loadSeconds, x.servedWindow, x.vramGiB, x.speeds]);
    const sp = (s: [number, number], d: [number, number, number]) => [{ promptTokens: s[0], decodeTokPerSec: s[1] }, { promptTokens: d[0], prefillTokPerSec: d[1], decodeTokPerSec: d[2] }];
    // a run that went over its card (2026-11-22): its one decode figure at the longer prompt and what was in use on the card
    const over = (card: object, window: number, decode: number, inUse: number) => [card, '2026-11-22', undefined, window, inUse, [{ promptTokens: 9558, decodeTokPerSec: decode }]];
    expect(long('qwen35-4b-131k')).toEqual([[AMD, '2026-11-22', 4.5, 131072, 7.3, sp([1617, 145.7], [9558, 6263, 138.7])], [NV, '2026-11-22', 4.5, 131072, 12.7, sp([1617, 145.5], [9558, 8942.4, 130.9])]]);
    expect(long('qwen35-4b-262k')).toEqual([[AMD, '2026-11-22', 4.6, 262144, 11.5, sp([1617, 145.2], [9558, 6419.5, 136.5])], over(NV, 262144, 53.9, 13.9)]);
    expect(long('qwen35-9b-131k')).toEqual([[AMD, '2026-11-22', 6, 131072, 9.6, sp([1617, 89.8], [9558, 3882.1, 87.5])], over(NV, 131072, 38.7, 13.3)]);
    expect(long('qwen35-9b-262k')).toEqual([[AMD, '2026-11-22', 6, 262144, 13.7, sp([1617, 91.4], [9558, 3969.4, 87.8])], over(NV, 262144, 31.3, 13.6)]);
    expect(long('gpt-oss-20b-131k')).toEqual([[AMD, '2026-11-22', 10.6, 131072, 14.2, sp([1615, 182.3], [9556, 5578.8, 175.2])]]);
    expect(long('qwen38-27b-mtp-131k')).toEqual([[AMD, '2026-11-22', 18.1, 131072, 30.8, sp([1617, 52.3], [9558, 790.5, 46.1])], [AMD, '2026-11-22', undefined, 262144, 31.3, [{ promptTokens: 1617, decodeTokPerSec: 23.2 }, { promptTokens: 9558, decodeTokPerSec: 20 }]]]);
    expect(long('qwen36-35b-a3b-131k')).toEqual([[AMD, '2026-11-22', 21.1, 131072, 27.5, sp([1617, 125], [9558, 4365.7, 116.8])]]);
    expect(long('qwen36-35b-a3b-262k')).toEqual([[AMD, '2026-11-22', 21.1, 262144, 30.1, sp([1617, 124.2], [9558, 4399.2, 118.6])]]);
    expect(long('gemma4-26b-a4b-131k')).toEqual([[AMD, '2026-11-22', 16.6, 131072, 23.3, sp([1619, 108.7], [9560, 2760.7, 103.6])]]);
    expect(long('gemma4-26b-a4b-262k')).toEqual([[AMD, '2026-11-22', 16.6, 262144, 25.9, sp([1619, 106], [9560, 2768.9, 103.4])]]);
    // what each long window asks of the card: the measured memory and about 1.5 GiB, so a 16 GiB card is offered only the
    // 4B at 131,072 (the one that held full speed there); 31, not 32 or 33, for the two that ran at the R9700's edge
    expect(['qwen35-4b-131k', 'qwen35-4b-262k', 'qwen35-9b-131k', 'qwen35-9b-262k', 'gpt-oss-20b-131k', 'qwen38-27b-mtp-131k', 'qwen36-35b-a3b-131k', 'qwen36-35b-a3b-262k', 'gemma4-26b-a4b-131k', 'gemma4-26b-a4b-262k'].map((id) => [id, prof(id).hardware?.minVramGiB]))
      .toEqual([['qwen35-4b-131k', 9], ['qwen35-4b-262k', 17], ['qwen35-9b-131k', 17], ['qwen35-9b-262k', 17], ['gpt-oss-20b-131k', 17], ['qwen38-27b-mtp-131k', 31], ['qwen36-35b-a3b-131k', 29], ['qwen36-35b-a3b-262k', 31], ['gemma4-26b-a4b-131k', 25], ['gemma4-26b-a4b-262k', 28]]);
    expect(prof('qwen38-27b-mtp-131k').settings).toEqual({ contextTokens: 131072, gpuLayers: 999, concurrentRequests: 1, speculative: { method: 'mtp' } });
    // the runs that went over their card (2026-11-22) are runs marked spilled, each naming the card it went over; no
    // profile carries them as a note any more, and none of them is ever a headline
    const spilled = r.catalog.profiles.flatMap((p) => measuredRuns(p).filter((x) => x.spilled).map((x) => [p.id, x.card, x.servedWindow]));
    expect(spilled).toEqual([['qwen35-4b-262k', NV, 262144], ['qwen35-9b-131k', NV, 131072], ['qwen35-9b-262k', NV, 262144], ['qwen38-27b-mtp-131k', AMD, 262144]]);
    expect(['qwen35-4b-262k', 'qwen35-9b-131k', 'qwen35-9b-262k', 'qwen38-27b-mtp-131k'].map((id) => prof(id).notes)).toEqual([['Each figure is one run.'], ['Each figure is one run.'], ['Each figure is one run.'], ['Each figure is one run.']]);
    expect(measuredRuns(prof('qwen35-9b-131k'))[1]!.notes).toEqual(['With the desktop on this 16 GiB card the window went over it: part of it ran from system memory, so it decoded slowly.', 'The card also carried the desktop (about 3 to 6 GiB before the model loaded), so the memory figure is the whole card\'s use, not the model\'s alone.']);
    expect(measuredRuns(prof('qwen38-27b-mtp-131k'))[1]!.notes).toEqual(['A 262,144 window went over this card (31.3 GiB in use of the R9700\'s 32): part of it ran from system memory, so it decoded slowly. The longer prompt\'s figure was written down as about 20.']);
    const only4080 = { ...BOTH_CARDS, gpus: [BOTH_CARDS.gpus[1]!] };
    expect(bestRunFor(prof('qwen35-4b-262k'), only4080)).toMatchObject({ kind: 'measured', match: 'other-card', run: { card: AMD } });
    expect(bestRunFor(prof('qwen38-27b-mtp-131k'), BOTH_CARDS, 262144)).toMatchObject({ match: 'this-card', run: { servedWindow: 131072 } });
    expect(measuredRuns(prof('qwen35-4b-131k'))[1]!.notes).toContain('The card also carried the desktop (about 3 to 6 GiB before the model loaded), so the memory figure is the whole card\'s use, not the model\'s alone.');
    expect(measuredRuns(prof('gpt-oss-20b-131k'))[0]!.notes).toContain('A second run at 131,072 decoded at 185.1 and 173.3 tokens a second at the same two depths.');
    // the one run whose tool call did not come back says so instead of claiming it
    expect(measuredRuns(prof('qwen36-35b-a3b-262k'))[0]!.notes).not.toContain('A tool call came back correct.');
    expect(measuredRuns(prof('qwen36-35b-a3b-262k'))[0]!.notes![1]).toMatch(/^No tool call came back on this run/);
    // the files: sizes and hashes as published
    expect(model('qwen35-4b-q4km').files).toEqual([{ path: 'Qwen3.5-4B-Q4_K_M.gguf', role: 'model', bytes: 2740937888, sha256: '00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4' }]);
    expect(model('qwen38-27b-q6k-qkv8').files.map((f) => [f.path, f.role, f.bytes, f.sha256])).toEqual([
      ['Qwen3.8-27B-Q6_K-QKV8-MTP.gguf', 'model', 23183967552, '0e9a210bd50b2c057add16bb2a7388a3ac8d9c47de040b8b6c397a1417ec28fb'],
      ['Qwen3.8-27B-Q6_K-QKV8.gguf', 'alternate', 22732646784, '6bd5285874c123c3a70d7517af1ae075d1d3bcb3e1da7ca03302434a3df90bb4'],
      ['mmproj-Qwen3.8-27B-F16.gguf', 'projector', 927607008, 'cb0a71fe9b84af2552fc6260acf8e9773a29d115c683aba01c72a7ac537b212b'],
    ]);
    expect(r.catalog.models.map((m) => [m.licence, m.source.kind === 'huggingface' ? m.source.revision : ''])).toEqual([['Apache-2.0', 'e87f176479d0855a907a41277aca2f8ee7a09523'], ['Apache-2.0', '3885219b6810b007914f3a7950a8d1b469d598a5'], ['Apache-2.0', 'd449b42d93e1c2c7bda5312f5c25c8fb91dfa9b4'], ['Apache-2.0', 'aa5f56c5538ad5794ac512cef086e095459b444e'], ['Apache-2.0', 'a483e9e6cbd595906af30beda3187c2663a1118c'], ['Apache-2.0', 'c099eb48e663fd284577b04978a94ffccb261841']]);
  });

  it('the estimates: each from a published benchmark anyone can open, with its hardware, build and method, the figures as published, never as measured', () => {
    const r = validateCatalogFile(SHIPPED_CATALOG, 'shipped');
    const prof = (id: string) => r.catalog.profiles.find((p) => p.id === id)!;
    const model = (id: string) => r.catalog.models.find((m) => m.id === id)!;
    const all = r.catalog.profiles.flatMap((p) => reportedRuns(p).map((run) => ({ id: p.id, run })));
    expect(all.map((x) => x.id)).toEqual(['qwen35-9b-32k', 'qwen36-35b-a3b-32k', 'gemma4-26b-a4b-32k']);
    for (const { run } of all) {
      expect(run.url).toMatch(/^https:\/\/github\.com\/[\w-]+\/[\w-]+$/);
      expect(run.build).toMatch(/^llama\.cpp commit [0-9a-f]{10}, /);
      expect(run.method).toContain('llama-bench');
      // tg128 is generated from an empty prompt: the decode figure sits on the row at 0, and the run says so
      expect(run.speeds.filter((s) => s.decodeTokPerSec !== undefined)).toEqual([{ promptTokens: 0, decodeTokPerSec: expect.any(Number) }]);
      expect(run.notes![0]).toContain('tg128');
    }
    // both models that came in on an estimate were measured afterwards and keep the estimate beside the measured run
    expect(measuredRuns(prof('qwen36-35b-a3b-32k'))).toEqual([expect.objectContaining({ card: { vendor: 'amd', deviceId: '7551' }, at: '2026-11-22', loadSeconds: 15.1, vramGiB: 25.5, servedWindow: 32768, speeds: [{ promptTokens: 1617, decodeTokPerSec: 123.2 }, { promptTokens: 9558, prefillTokPerSec: 4474.1, decodeTokPerSec: 117.7 }] })]);
    expect(prof('qwen36-35b-a3b-32k').notes).toEqual(['Each figure is one run.']);
    expect(measuredRuns(prof('gemma4-26b-a4b-32k'))).toEqual([expect.objectContaining({ card: { vendor: 'amd', deviceId: '7551' }, at: '2026-11-22', loadSeconds: 12.1, vramGiB: 21.2, servedWindow: 32768, speeds: [{ promptTokens: 1619, decodeTokPerSec: 105.4 }, { promptTokens: 9560, prefillTokPerSec: 2828, decodeTokPerSec: 100.9 }] })]);
    expect(bestRunFor(prof('gemma4-26b-a4b-32k'), BOTH_CARDS)).toMatchObject({ kind: 'measured', match: 'this-card' });
    for (const id of ['qwen36-35b-a3b-32k', 'gemma4-26b-a4b-32k']) {
      expect(reportedRuns(prof(id))[0]).toMatchObject({ source: 'truelies444\'s R9700 benchmarks (GitHub)', url: 'https://github.com/truelies444/amd-radeon-ai-pro-r9700-llama-cpp-rocm-benchmarks', at: '2026-05-01', card: { vendor: 'amd', deviceId: '7551' }, build: 'llama.cpp commit d77599234e, ROCm 7.2.2' });
    }
    expect(reportedRuns(prof('qwen36-35b-a3b-32k'))[0]!.speeds).toEqual([
      { promptTokens: 512, prefillTokPerSec: 2653.96 }, { promptTokens: 1024, prefillTokPerSec: 2562.32 }, { promptTokens: 2048, prefillTokPerSec: 2477.7 }, { promptTokens: 4096, prefillTokPerSec: 2369.2 },
      { promptTokens: 8192, prefillTokPerSec: 2210.13 }, { promptTokens: 16384, prefillTokPerSec: 1977.61 }, { promptTokens: 32768, prefillTokPerSec: 1636.86 }, { promptTokens: 0, decodeTokPerSec: 77.25 },
    ]);
    expect(reportedRuns(prof('gemma4-26b-a4b-32k'))[0]!.speeds).toEqual([
      { promptTokens: 512, prefillTokPerSec: 3079.41 }, { promptTokens: 1024, prefillTokPerSec: 3003.94 }, { promptTokens: 2048, prefillTokPerSec: 2795.09 }, { promptTokens: 4096, prefillTokPerSec: 2667.01 },
      { promptTokens: 8192, prefillTokPerSec: 2463.88 }, { promptTokens: 16384, prefillTokPerSec: 2173.67 }, { promptTokens: 32768, prefillTokPerSec: 1781.85 }, { promptTokens: 0, decodeTokPerSec: 74.26 },
    ]);
    expect(reportedRuns(prof('qwen35-9b-32k'))[0]).toMatchObject({ source: 'PMZFX\'s Arc Pro B70 benchmarks (GitHub)', url: 'https://github.com/PMZFX/intel-arc-pro-b70-benchmarks', at: '2026-04-21', build: 'llama.cpp commit ec6f7a6a5c, SYCL', speeds: [{ promptTokens: 512, prefillTokPerSec: 2302 }, { promptTokens: 0, decodeTokPerSec: 60.2 }] });
    // the files are the ones the R9700 benchmark names, with the Hub's sizes and hashes
    expect(model('qwen36-35b-a3b-ud-q5km').files.map((f) => [f.path, f.role, f.bytes, f.sha256])).toEqual([
      ['Qwen3.6-35B-A3B-UD-Q5_K_M.gguf', 'model', 26456194016, 'c13ce26253ea334df472bd8fbd2d6da66d8a41195c17f6fcbf44c4d20ece0932'],
      ['mmproj-F16.gguf', 'projector', 899283680, '8971ee4f331ff0a4c609374f32984b3d4e6dc086c0aa35f1d637fad1829e887f'],
    ]);
    expect(model('gemma4-26b-a4b-ud-q5km').files.map((f) => [f.path, f.role, f.bytes, f.sha256])).toEqual([
      ['gemma-4-26B-A4B-it-UD-Q5_K_M.gguf', 'model', 21150365408, '769d386a69d43782321c1bad04d41d29a2e84b2c06e6a277cd99fd6265ec0e80'],
      ['mmproj-F16.gguf', 'projector', 1193058784, '418a6d8723067cd712235facbbc5cba6c8fbbd413fc1292d2aace5a027d5a42f'],
    ]);
    // the default set is the model file alone; the projector comes when asked
    expect(catalogSet(model('qwen36-35b-a3b-ud-q5km')).files.map((f) => f.path)).toEqual(['Qwen3.6-35B-A3B-UD-Q5_K_M.gguf']);
    // with only its estimate a profile headlines it, said as one; with a measured run it never does
    const est = bestRunFor({ reported: prof('qwen36-35b-a3b-32k').reported }, BOTH_CARDS)!;
    expect(est).toMatchObject({ kind: 'reported', match: 'reported', phrase: 'estimated from truelies444\'s R9700 benchmarks (GitHub)' });
    expect(runHeadline(est.run)).toMatchObject({ tokPerSec: 77.25, what: 'decode', text: 'about 77 tokens a second' });
    expect(bestRunFor(prof('qwen36-35b-a3b-32k'), BOTH_CARDS)).toMatchObject({ kind: 'measured', match: 'this-card' });
    expect(bestRunFor(prof('qwen35-9b-32k'), BOTH_CARDS)).toMatchObject({ kind: 'measured', match: 'this-card' });
    expect(bestRunFor(prof('qwen35-9b-32k'), null)).toMatchObject({ kind: 'measured' });
  });

  it('every shipped model can be fetched as a set of files with hashes; the 27B\'s default set is the MTP file and the projector', () => {
    const r = validateCatalogFile(SHIPPED_CATALOG, 'shipped');
    for (const m of r.catalog.models) {
      const set = catalogSet(m);
      expect(set.problem).toBeUndefined();
      expect(set.files.length).toBeGreaterThan(0);
      expect(set.files.every((f) => /^[0-9a-f]{64}$/.test(f.sha256) && f.bytes > 0)).toBe(true);
    }
    const q27 = r.catalog.models.find((m) => m.id === 'qwen38-27b-q6k-qkv8')!;
    expect(catalogSet(q27).files.map((f) => f.path)).toEqual(['Qwen3.8-27B-Q6_K-QKV8-MTP.gguf', 'mmproj-Qwen3.8-27B-F16.gguf']);
    // the file without the MTP head comes only when asked
    expect(catalogSet(q27, ['model', 'alternate']).files.map((f) => f.path)).toEqual(['Qwen3.8-27B-Q6_K-QKV8-MTP.gguf', 'Qwen3.8-27B-Q6_K-QKV8.gguf']);
    expect(catalogSet(r.catalog.models[0]!).files.map((f) => f.path)).toEqual(['Qwen3.5-4B-Q4_K_M.gguf']);
  });

  it('against the owner\'s PC (an R9700 and a 4080 SUPER): every profile applies; on the 16 GiB card alone, of the long windows only the 4B\'s 131,072', () => {
    const view = linkCatalog([{ origin: 'shipped', source: 'shipped', catalog: validateCatalogFile(SHIPPED_CATALOG, 'shipped').catalog }]).catalog;
    expect(judgeCatalog(view, BOTH_CARDS).profiles.every((p) => p.verdict.applies === true)).toBe(true);
    const only4080 = { ...BOTH_CARDS, gpus: [BOTH_CARDS.gpus[1]!] };
    expect(judgeCatalog(view, only4080).profiles.map((p) => [p.id, p.verdict.applies])).toEqual([
      ['qwen35-4b-32k', true], ['qwen35-4b-131k', true], ['qwen35-4b-262k', false], ['qwen35-9b-32k', true], ['qwen35-9b-131k', false], ['qwen35-9b-262k', false],
      ['gpt-oss-20b-32k', false], ['gpt-oss-20b-131k', false], ['gpt-oss-20b-8k', true], ['qwen38-27b-mtp-32k', false], ['qwen38-27b-mtp-131k', false],
      ['qwen36-35b-a3b-32k', false], ['qwen36-35b-a3b-131k', false], ['qwen36-35b-a3b-262k', false], ['gemma4-26b-a4b-32k', false], ['gemma4-26b-a4b-131k', false], ['gemma4-26b-a4b-262k', false],
    ]);
  });
});

describe('The user\'s own files', () => {
  it('reads every good file, reports each bad one by name, and never throws', () => {
    const data = dataDir(), dir = catalogDir(data);
    fs.writeFileSync(path.join(dir, 'a-good.json'), `${String.fromCharCode(0xfeff)}${JSON.stringify({ version: 1, models: [MODEL], profiles: [PROFILE] })}`);
    fs.writeFileSync(path.join(dir, 'b-broken.json'), '{ not json');
    fs.writeFileSync(path.join(dir, 'c-big.json'), `{"version":1,"notes":"${'x'.repeat(CATALOG_MAX_BYTES)}"}`);
    fs.writeFileSync(path.join(dir, 'd-entry.json'), JSON.stringify({ version: 1, engines: [{ id: 'bad', name: 'Bad', kind: 'llama-cpp', homepage: 'http://x.example/' }] }));
    fs.writeFileSync(path.join(dir, 'readme.txt'), 'not a catalog file, not read');
    fs.mkdirSync(path.join(dir, 'nested'));
    fs.writeFileSync(path.join(dir, 'nested', 'deep.json'), JSON.stringify({ version: 1, models: [{ ...MODEL, id: 'deep' }] }));
    fs.mkdirSync(path.join(dir, 'e-folder.json'));
    const r = new LocalCatalog({ shipped: ENGINES_ONLY, dataDir: data }).read();
    expect(r.catalog.models.map((m) => [m.id, m.origin, m.from])).toEqual([['qwen-small', 'user', 'a-good.json']]);
    expect(r.catalog.profiles.map((p) => [p.id, p.engine, p.from])).toEqual([['qwen-small-vulkan', 'llama-cpp-vulkan', 'a-good.json']]);
    expect(r.catalog.engines).toHaveLength(8);
    expect(r.problems).toEqual([
      'b-broken.json: it is not valid JSON, so nothing in it is used.',
      'c-big.json: it is larger than 1 MiB, so it is not read.',
      'd-entry.json: engine "bad": homepage must be an https:// address. It is left out.',
      'e-folder.json: it is a folder; only files directly inside the catalog folder are read.',
    ]);
  });

  it('reads at most 50 files, in name order, and names the rest', () => {
    const data = dataDir(), dir = catalogDir(data);
    for (let i = 1; i <= 51; i++) fs.writeFileSync(path.join(dir, `f${String(i).padStart(2, '0')}.json`), JSON.stringify({ version: 1, models: [{ ...MODEL, id: `m${i}` }] }));
    const r = new LocalCatalog({ shipped: ENGINES_ONLY, dataDir: data }).read();
    expect(r.catalog.models).toHaveLength(50);
    expect(r.catalog.models.at(-1)!.id).toBe('m50');
    expect(r.problems).toEqual(['51 catalog files are in the folder; only the first 50 by name are read, so f51.json is not.']);
  });

  it('never follows a link to a file', (ctx) => {
    const data = dataDir(), dir = catalogDir(data), outside = dataDir();
    fs.writeFileSync(path.join(outside, 'elsewhere.json'), JSON.stringify({ version: 1, models: [MODEL] }));
    try { fs.symlinkSync(path.join(outside, 'elsewhere.json'), path.join(dir, 'linked.json'), 'file'); }
    catch { ctx.skip(); return; } // Windows refuses a file link without Developer Mode or the right to make one
    const r = new LocalCatalog({ shipped: ENGINES_ONLY, dataDir: data }).read();
    expect(r.catalog.models).toEqual([]);
    expect(r.problems).toEqual(['linked.json: it is a link; the catalog does not follow links, so it is not read.']);
  });

  it('never follows the folder itself when it is a link (a junction, which Windows lets anyone make)', () => {
    const data = dataDir(), outside = dataDir();
    fs.writeFileSync(path.join(outside, 'elsewhere.json'), JSON.stringify({ version: 1, models: [MODEL] }));
    fs.symlinkSync(outside, path.join(data, 'local-catalog'), 'junction');
    const r = new LocalCatalog({ shipped: ENGINES_ONLY, dataDir: data }).read();
    expect(r.catalog.models).toEqual([]);
    expect(r.problems).toEqual([`${path.join(data, 'local-catalog')} is a link; the catalog does not follow links, so no file in it is read.`]);
  });

  it('no folder is no problem; the catalog is kept 15 s, then read again', () => {
    let t = 1_000_000;
    const data = dataDir(), cat = new LocalCatalog({ shipped: ENGINES_ONLY, dataDir: data, now: () => t });
    expect(cat.read()).toMatchObject({ problems: [], catalog: { models: [] } });
    expect(fs.existsSync(path.join(data, 'local-catalog'))).toBe(false);
    fs.writeFileSync(path.join(catalogDir(data), 'a.json'), JSON.stringify({ version: 1, models: [MODEL] }));
    t += 14_000;
    expect(cat.read().catalog.models).toEqual([]);
    t += 2_000;
    expect(cat.read().catalog.models.map((m) => m.id)).toEqual(['qwen-small']);
  });

  it('a user\'s entry cannot replace a shipped one', () => {
    const data = dataDir();
    fs.writeFileSync(path.join(catalogDir(data), 'mine.json'), JSON.stringify({ version: 1, engines: [{ id: 'ollama', name: 'My Ollama', kind: 'ollama', homepage: 'https://ollama.com/', native: { route: 'own', binary: 'ollama.exe', source: { kind: 'installer-page', url: 'https://ollama.com/' } } }] }));
    const r = new LocalCatalog({ shipped: ENGINES_ONLY, dataDir: data }).read();
    expect(r.catalog.engines.find((e) => e.id === 'ollama')).toMatchObject({ name: 'Ollama', origin: 'shipped' });
    expect(r.problems).toEqual(['engine "ollama" in mine.json: the id is already used in the shipped catalog, so this one is left out.']);
  });
});

describe('GET /api/local/catalog', () => {
  /** A profiler whose reading is the stand-in (or none); reading it again would fail the test. */
  const standIn = (h: ReturnType<typeof testApp>, reading: HardwareProfile | null) => {
    const profiler = new HardwareProfiler({ run: async () => { throw new Error('the catalog must never start a hardware reading'); } });
    vi.spyOn(profiler, 'latest').mockReturnValue(reading);
    const read = vi.spyOn(profiler, 'read');
    localHardware(h.ctx, profiler);
    return read;
  };

  it('answers the catalog with each engine\'s verdict, the problems and the folder; with no reading every verdict is null', async () => {
    const h = testApp(), read = standIn(h, null);
    localCatalog(h.ctx, new LocalCatalog({ shipped: ENGINES_ONLY, dataDir: h.ctx.config.dataDir }));
    fs.writeFileSync(path.join(catalogDir(h.ctx.config.dataDir), 'mine.json'), JSON.stringify({ version: 1, models: [MODEL], profiles: [PROFILE, { ...PROFILE, id: 'dangling', model: 'nothing' }] }));
    const r = await call(h.app, 'GET', '/api/local/catalog');
    expect(r.status).toBe(200);
    expect(Object.keys(r.json).sort()).toEqual(['catalog', 'files', 'folder', 'hardwareAt', 'problems']);
    // three passed validation (the dangling profile is left out later, when the catalog is linked)
    expect(r.json.files).toEqual([{ name: 'mine.json', entries: 3 }]);
    expect(r.json.folder).toBe(path.join(h.ctx.config.dataDir, 'local-catalog'));
    expect(r.json.hardwareAt).toBeNull();
    expect(r.json.catalog.engines).toHaveLength(8);
    expect(r.json.catalog.engines.every((e: { verdict: { applies: unknown } }) => e.verdict.applies === null)).toBe(true);
    expect(r.json.catalog.models).toEqual([expect.objectContaining({ id: 'qwen-small', origin: 'user', from: 'mine.json' })]);
    expect(r.json.catalog.models[0]).not.toHaveProperty('verdict');
    expect(r.json.catalog.profiles).toEqual([expect.objectContaining({ id: 'qwen-small-vulkan', verdict: { applies: null, why: 'Needs no particular hardware; the hardware has not been read yet.' } })]);
    expect(r.json.problems).toEqual(['profile "dangling" in mine.json: there is no model "nothing", so it is left out.']);
    expect(read).not.toHaveBeenCalled();
  });

  it('with a reading: each engine matched against it, and the reading\'s time', async () => {
    const h = testApp(), read = standIn(h, HARDWARE);
    localCatalog(h.ctx, new LocalCatalog({ shipped: ENGINES_ONLY, dataDir: h.ctx.config.dataDir }));
    const r = await call(h.app, 'GET', '/api/local/catalog');
    expect(r.json.hardwareAt).toBe(HARDWARE.at);
    const verdict = (id: string) => r.json.catalog.engines.find((e: { id: string }) => e.id === id).verdict;
    expect(verdict('llama-cpp-vulkan')).toEqual({ applies: true, why: 'Needs no particular hardware.' });
    expect(verdict('llama-cpp-cuda')).toEqual({ applies: false, why: 'Needs an NVIDIA card; this PC has no NVIDIA card.' });
    expect(verdict('llama-cpp-rocm-container')).toEqual({ applies: true, why: 'Needs an AMD card (device 7551); this PC has one with 31.7 GiB.' });
    expect(read).not.toHaveBeenCalled();
  });

  it('says the module is off, like its siblings, when Local models is off', async () => {
    const h = testApp({ modulesOff: ['local-models'] });
    const r = await call(h.app, 'GET', '/api/local/catalog');
    expect([r.status, r.json.code]).toEqual([404, 'MODULE_OFF']);
    expect((await call(h.app, 'POST', '/api/local/catalog/files', { name: 'a.json', content: '{}' })).status).toBe(404);
  });
});

// ---------------------------------------------------------------------------------------------- the owner's own builds (C6)

const EXAMPLE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'docs', 'local-catalog', 'r9700-owner-builds.catalog.json');

describe('The owner\'s own builds (cockpit plan C6): the example file', () => {
  it('validates with no problem as a user\'s file and links against the shipped catalog: two linked engines, three models, three profiles', () => {
    const raw = JSON.parse(fs.readFileSync(EXAMPLE, 'utf8'));
    const own = validateCatalogFile(raw, 'user');
    expect(own.problems).toEqual([]);
    expect(own.catalog.engines.map((e) => [e.id, e.linked?.endpoint])).toEqual([['strata-r9700', 'strata-flash-next'], ['vllm-dflash-r9700', 'qwen-27b-dflash']]);
    expect(own.catalog.models.map((m) => [m.id, m.source.kind, m.files.length])).toEqual([['qwen38-flash-next-gsq-iq3xxs', 'local', 3], ['qwen38-27b-mxfp4-dflash2', 'local', 0], ['qwen38-27b-q6k-qkv8-mtp', 'local', 3]]);
    // the facts as given, nothing rounded
    const prof = (id: string) => own.catalog.profiles.find((p) => p.id === id)!;
    expect(measuredRuns(prof('strata-flash-next-262k'))[0]!.speeds).toEqual([{ promptTokens: 57, decodeTokPerSec: 92.3 }, { promptTokens: 119988, prefillTokPerSec: 1472.1 }, { promptTokens: 239990, prefillTokPerSec: 1221.1 }]);
    expect(measuredRuns(prof('qwen27-dflash-262k'))[0]!.speeds).toEqual([{ promptTokens: 120000, prefillTokPerSec: 2041, decodeTokPerSec: 63.8 }]);
    expect(measuredRuns(prof('qwen27-llamacpp-mtp-32k'))[0]).toMatchObject({ loadSeconds: 18.1, vramGiB: 23.8, servedWindow: 32768, source: 'docs/LOCAL-COCKPIT-PLAN-2026-11-21.md, Gate results' });
    // no command, no path and no script anywhere in it
    const text = JSON.stringify(raw);
    expect(text).not.toMatch(/\.ps1|\.exe|\.sh\b|\\\\|"launcher"|"stop"|"command"|"args"|"cwd"/);
    // linked: with the shipped catalog, every profile resolves (the third on the shipped llama-cpp-winget)
    const linked = validateCatalogFile(SHIPPED_CATALOG, 'shipped');
    const view = linkCatalog([{ origin: 'shipped', source: 'shipped', catalog: linked.catalog }, { origin: 'user', source: 'r9700-owner-builds.catalog.json', catalog: own.catalog }]);
    expect(view.problems).toEqual([]);
    expect(view.catalog.profiles.filter((p) => p.origin === 'user').map((p) => [p.id, p.engine])).toEqual([['strata-flash-next-262k', 'strata-r9700'], ['qwen27-dflash-262k', 'vllm-dflash-r9700'], ['qwen27-llamacpp-mtp-32k', 'llama-cpp-winget']]);
    const judged = judgeCatalog(view.catalog, HARDWARE);
    expect(judged.profiles.every((p) => p.verdict.applies === true)).toBe(true);
    // starter models (2026-11-22): the file repeats the shipped 27B as a model of its own, under ids that do not clash
    const ids = (c: { models: Array<{ id: string }>; profiles: Array<{ id: string }>; engines: Array<{ id: string }> }) => [...c.engines, ...c.models, ...c.profiles].map((e) => e.id);
    expect(ids(own.catalog).filter((x) => ids(linked.catalog).includes(x))).toEqual([]);
    expect(view.catalog.models.filter((m) => m.origin === 'user')).toHaveLength(3);
    expect(view.catalog.profiles).toHaveLength(20);
  });
});

describe('The owner\'s own builds (cockpit plan C6): the one writer', () => {
  const good = () => JSON.stringify({ version: 1, models: [MODEL], profiles: [PROFILE] });

  it('adds a good file, made with its folder when it is missing, and the catalog reads it at once', () => {
    const data = dataDir(), cat = new LocalCatalog({ shipped: ENGINES_ONLY, dataDir: data });
    expect(cat.read().catalog.models).toEqual([]);
    expect(cat.addFile('mine.json', good())).toEqual({ name: 'mine.json', written: true, entries: 2, problems: [] });
    expect(fs.readFileSync(path.join(data, 'local-catalog', 'mine.json'), 'utf8')).toBe(good());
    expect(cat.read().catalog.models.map((m) => [m.id, m.from])).toEqual([['qwen-small', 'mine.json']]);
    expect(cat.report(null).files).toEqual([{ name: 'mine.json', entries: 2 }]);
    expect(fs.readdirSync(path.join(data, 'local-catalog'))).toEqual(['mine.json']);
  });

  it('writes nothing for a file with a problem, which is the answer; refuses a name taken, a name with a folder, a name not .json and oversize', () => {
    const data = dataDir(), cat = new LocalCatalog({ shipped: ENGINES_ONLY, dataDir: data });
    expect(cat.addFile('bad.json', JSON.stringify({ version: 1, models: [MODEL, { ...MODEL, id: 'x', source: { kind: 'huggingface', repo: 'nope', revision: 'b'.repeat(40) } }] }))).toEqual({ name: 'bad.json', written: false, entries: 0, problems: ['model "x": source.repo must be "owner/name" (letters, digits, dots, dashes, underscores). It is left out.'] });
    expect(cat.addFile('broken.json', '{ nope')).toEqual({ name: 'broken.json', written: false, entries: 0, problems: ['It is not valid JSON, so nothing was written.'] });
    expect(cat.addFile('v2.json', '{"version":2}').problems[0]).toMatch(/^Its version is 2;/);
    expect(cat.addFile('empty.json', '{"version":1}').problems).toEqual(['It holds no engine, model or profile, so nothing was written.']);
    expect(fs.existsSync(path.join(data, 'local-catalog'))).toBe(false);
    cat.addFile('mine.json', good());
    expect(() => cat.addFile('mine.json', good())).toThrow(/is in the catalog folder already/);
    expect(() => cat.addFile('MINE.json', good())).toThrow(/is in the catalog folder already/);
    for (const name of ['sub/x.json', '..\\x.json', 'x.txt', '.json', 'C:x.json', '', 7]) expect(() => cat.addFile(name, good())).toThrow(/bare \.json file name/);
    expect(() => cat.addFile('big.json', `{"version":1,"notes":"${'x'.repeat(1024 * 1024)}"}`)).toThrow(/larger than 1 MiB/);
    expect(() => cat.addFile('text.json', { version: 1 })).toThrow(/file's text/);
    expect(fs.readdirSync(path.join(data, 'local-catalog'))).toEqual(['mine.json']);
  });

  it('never writes through a linked folder', () => {
    const data = dataDir(), outside = dataDir();
    fs.symlinkSync(outside, path.join(data, 'local-catalog'), 'junction');
    const cat = new LocalCatalog({ shipped: ENGINES_ONLY, dataDir: data });
    expect(() => cat.addFile('mine.json', good())).toThrow(/is a link/);
    expect(() => cat.removeFile('mine.json')).toThrow(/is a link/);
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it('removes one plain file directly in the folder, and nothing else', (ctx) => {
    const data = dataDir(), dir = catalogDir(data), outside = dataDir(), cat = new LocalCatalog({ shipped: ENGINES_ONLY, dataDir: data });
    cat.addFile('mine.json', good());
    expect(cat.read().catalog.models).toHaveLength(1);
    expect(cat.removeFile('mine.json')).toEqual({ removed: 'mine.json' });
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(cat.read().catalog.models).toEqual([]);
    expect(() => cat.removeFile('mine.json')).toThrow(/There is no mine\.json/);
    expect(() => cat.removeFile('../other.json')).toThrow(/bare \.json file name/);
    fs.mkdirSync(path.join(dir, 'folder.json'));
    expect(() => cat.removeFile('folder.json')).toThrow(/not a plain file/);
    fs.symlinkSync(outside, path.join(dir, 'junction.json'), 'junction');
    expect(() => cat.removeFile('junction.json')).toThrow(/is a link/);
    fs.writeFileSync(path.join(outside, 'target.json'), good());
    try { fs.symlinkSync(path.join(outside, 'target.json'), path.join(dir, 'linked.json'), 'file'); }
    catch { ctx.skip(); return; } // Windows refuses a file link without Developer Mode or the right to make one
    expect(() => cat.removeFile('linked.json')).toThrow(/is a link/);
    expect(fs.existsSync(path.join(outside, 'target.json'))).toBe(true);
  });

  it('the routes: only the owner\'s page (page key, approval token, Origin) adds or removes; the answer carries the problems', async () => {
    const h = testApp();
    localCatalog(h.ctx, new LocalCatalog({ shipped: ENGINES_ONLY, dataDir: h.ctx.config.dataDir }));
    const owner = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
    const partial = [{ ...owner, ...NO_PAGE_KEY }, { origin: 'http://127.0.0.1:4871' }, { 'x-agentic-os-approval': h.ctx.orchestration.approvalToken }];
    for (const headers of partial) {
      expect((await call(h.app, 'POST', '/api/local/catalog/files', { name: 'mine.json', content: good() }, headers)).status).toBe(403);
      expect((await call(h.app, 'POST', '/api/local/catalog/files/remove', { name: 'mine.json' }, headers)).status).toBe(403);
    }
    expect(fs.existsSync(path.join(h.ctx.config.dataDir, 'local-catalog'))).toBe(false);
    const bad = await call(h.app, 'POST', '/api/local/catalog/files', { name: 'bad.json', content: '{"version":1,"engines":[{"id":"x"}]}' }, owner);
    expect([bad.status, bad.json.written, bad.json.problems]).toEqual([200, false, ['engine "x": name must be some text. It is left out.']]);
    const added = await call(h.app, 'POST', '/api/local/catalog/files', { name: 'mine.json', content: good() }, owner);
    expect([added.status, added.json]).toEqual([200, { name: 'mine.json', written: true, entries: 2, problems: [] }]);
    expect((await call(h.app, 'GET', '/api/local/catalog')).json.files).toEqual([{ name: 'mine.json', entries: 2 }]);
    expect((await call(h.app, 'POST', '/api/local/catalog/files', { name: 'mine.json', content: good() }, owner)).status).toBe(409);
    expect((await call(h.app, 'POST', '/api/local/catalog/files', { name: 'a/b.json', content: good() }, owner)).status).toBe(400);
    const removed = await call(h.app, 'POST', '/api/local/catalog/files/remove', { name: 'mine.json' }, owner);
    expect([removed.status, removed.json]).toEqual([200, { removed: 'mine.json' }]);
    expect((await call(h.app, 'POST', '/api/local/catalog/files/remove', { name: 'mine.json' }, owner)).status).toBe(404);
    expect(fs.readdirSync(path.join(h.ctx.config.dataDir, 'local-catalog'))).toEqual([]);
  });
});
