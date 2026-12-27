import { describe, expect, it } from 'vitest';
import { fitCards, type GpuFact, type HardwareProfile } from './local-hardware.js';
import type { GgufFacts, LibraryModel, LibraryReport } from './local-models.js';
import type { CatalogReport } from './local-catalog.js';
import type { EnginesReport, EngineRowView } from './local-engines.js';
import type { DetectionReport } from './local-backends.js';
import type { LlamaCapabilities, ProfilesReport } from './local-profiles.js';
import { serverDraft, windowLadder, type EngineChoice, type SetupState } from './local-setup.js';
import { oneClickFolders, planOneClick } from './local-oneclick.js';
import { parseGgufHeader } from '../server/local/gguf.js';

/**
 * Planned equals launched for the one-press setup (review 2026-11-24, L3/P3): the plan carries the flash-attention decision
 * it judged its window with, and serverDraft (the profile step's launch arguments) passes exactly that, instead of
 * deciding again from the build read it makes later. The window the plan judged is the one launched.
 */
const GIB = 1024 ** 3, MIB = 1024 ** 2, AT = '2026-11-24T10:00:00.000Z', SHA40 = 'a'.repeat(40);
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const gstr = (s: string) => { const b = Buffer.from(s); return Buffer.concat([u64(b.length), b]); };
const facts = (kv: Array<[string, 'u32' | 'str', number | string]>): GgufFacts => {
  const buf = Buffer.concat([Buffer.from('GGUF'), u32(3), u64(0), u64(kv.length), ...kv.flatMap(([k, t, v]) => [gstr(k), t === 'u32' ? Buffer.concat([u32(4), u32(v as number)]) : Buffer.concat([u32(8), gstr(v as string)])])]);
  const r = parseGgufHeader(buf);
  if (r.kind !== 'ok') throw new Error('bad header fixture');
  return r.facts;
};
const Q9_FACTS = facts([['general.architecture', 'str', 'qwen35'], ['general.name', 'str', 'Qwen3.5 9B'], ['general.file_type', 'u32', 15], ['qwen35.context_length', 'u32', 262144], ['qwen35.block_count', 'u32', 32], ['qwen35.full_attention_interval', 'u32', 4], ['qwen35.attention.head_count', 'u32', 16], ['qwen35.attention.head_count_kv', 'u32', 4], ['qwen35.attention.key_length', 'u32', 256], ['qwen35.attention.value_length', 'u32', 256]]);
const LLAMA_FACTS = facts([['general.architecture', 'str', 'llama'], ['general.name', 'str', 'Llama 3.1 8B'], ['general.file_type', 'u32', 15], ['llama.context_length', 'u32', 131072], ['llama.block_count', 'u32', 32], ['llama.attention.head_count', 'u32', 32], ['llama.attention.head_count_kv', 'u32', 8], ['llama.attention.key_length', 'u32', 128], ['llama.attention.value_length', 'u32', 128]]);

const rtx = (freeGiB: number): HardwareProfile => {
  const g: GpuFact = {
    id: 'nv-2702', name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia', vendorId: '10de', deviceId: '2702', driver: '621.24', integrated: { value: false, source: 'vulkaninfo' },
    drivesDisplay: { value: true, source: 'display-config' }, dedicatedTotalBytes: { value: 16376 * MIB, source: 'nvidia-smi' },
    dedicatedUsedBytes: { value: 16376 * MIB - Math.round(freeGiB * GIB), source: 'nvidia-smi' }, dedicatedFreeBytes: { value: Math.round(freeGiB * GIB), source: 'nvidia-smi' },
  };
  return { at: AT, tookMs: 1, platform: 'win32', gpus: [g], left: [], memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 30 * GIB, source: 'node-os' } }, routes: [{ name: 'Vulkan', state: 'available', evidence: 'vulkan-1.dll', source: 'system32' }], sources: [], notes: [] };
};
const libModel = (fileName: string, bytes: number, f: GgufFacts, sha256?: string): LibraryModel => ({
  id: fileName, folder: 'D:\\Models', path: `D:\\Models\\${fileName}`, relative: fileName, fileName, format: 'gguf', role: 'model', bytes, parts: { found: 1, expected: null }, modifiedAt: AT,
  header: { state: 'read', facts: f, readBytes: 4096 }, usedBy: [],
  ...(sha256 ? { record: { repo: 'org/repo', revision: SHA40, sha256, bytes, verified: true, holds: true } } : {}),
});
const library = (m: LibraryModel): LibraryReport => ({ at: AT, tookMs: 1, folders: [{ path: 'D:\\Models', state: 'ok', modelCount: 1, modelBytes: m.bytes, folderBytes: m.bytes, fileCount: 1, drive: { freeBytes: 400 * GIB, totalBytes: 1000 * GIB }, partials: [] }], models: [m], download: null, notes: [], set: null });
const EMPTY_CATALOG = { catalog: { engines: [], models: [], profiles: [] }, problems: [], folder: '', files: [], hardwareAt: AT } as unknown as CatalogReport;
const PROGRAM = 'D:\\Engines\\llama-cpp-vulkan\\b12395\\llama-server.exe';
const ENGINE: EngineChoice = { program: PROGRAM, label: 'llama.cpp server (Vulkan) b12395', source: 'installed', route: 'vulkan' };
const ROW: EngineRowView = { id: 'llama-cpp-vulkan', name: 'llama.cpp server (Vulkan)', origin: 'shipped', from: 'shipped', kind: 'llama-cpp', homepage: 'https://github.com/ggml-org/llama.cpp', verdict: { applies: true, why: '' }, route: 'vulkan', source: 'github-release', repo: 'ggml-org/llama.cpp', installable: { ok: true },
  installs: [{ engine: 'llama-cpp-vulkan', name: 'llama.cpp server (Vulkan)', kind: 'llama-cpp', route: 'vulkan', tag: 'b12395', dir: 'D:\\Engines\\llama-cpp-vulkan\\b12395', binary: PROGRAM, files: 40, bytes: 90 * MIB, installedAt: AT, assets: [] }] } as unknown as EngineRowView;
const ENGINES: EnginesReport = { folder: 'D:\\Engines', engines: [ROW], detected: [], install: null, catalogFolder: 'D:\\Data\\local-catalog', problems: [], hardwareAt: AT, detectedAt: AT } as unknown as EnginesReport;
const DETECTION = { at: AT, tookMs: 1, wsl: { present: false, distros: [] }, docker: { present: false, engineRunning: false, containers: [] }, configured: [], probed: [], notes: [], backends: [] } as unknown as DetectionReport;
const PROFILES: ProfilesReport = { profiles: [], backends: [{ kind: 'llama-cpp', label: 'llama.cpp server', startable: true, health: '/health', defaultPort: 9931 }] } as unknown as ProfilesReport;
const CAPS: LlamaCapabilities = { flags: ['--spec-type', '--mmproj', '--alias', '-np', '--kv-unified', '--flash-attn'], specTypes: [], kvTypes: [], loadModes: [], flashAttention: true, at: AT };

/** The one-press plan for a library file, as the service makes it before (or without) any cached --help read. */
const planFor = (m: LibraryModel, hw: HardwareProfile, capabilities?: LlamaCapabilities) => {
  const lib = library(m), folders = oneClickFolders({ home: 'C:\\Users\\you', library: lib, engines: ENGINES });
  return planOneClick({ hardware: hw, catalog: EMPTY_CATALOG, engines: ENGINES, detection: DETECTION, library: lib, profiles: PROFILES, folders, space: { models: { path: folders.models, read: 'C:\\', drive: 'D:', freeBytes: 400 * GIB }, engines: { path: folders.engines, read: 'C:\\', drive: 'D:', freeBytes: 400 * GIB } }, choice: { model: `file:${m.id}` }, ...(capabilities ? { capabilities } : {}) });
};
/** The launch arguments the profile step builds: serverDraft with the build read it makes then (capable) and the plan's decision. */
const launchFor = (m: LibraryModel, hw: HardwareProfile, planned: NonNullable<ReturnType<typeof planFor>['model']>['flashAttention']) =>
  serverDraft(m, ENGINE, { hardware: hw, library: library(m), catalog: EMPTY_CATALOG, profiles: PROFILES, detection: DETECTION, capabilities: CAPS, ...(planned ? { plannedFlashAttention: planned } : {}) } as unknown as SetupState);

describe('One-press: the launch passes the flash attention and window the plan judged', () => {
  const LLAMA_SHA = 'b3bdbf23b47d7e6bb791c99b206deb169cd5a96362a9e3399028df2faacdc506';

  it('a plan made with no cached --help (flash attention left to the build): launched with no --flash-attn, at the plan\'s window', () => {
    const m = libModel('Llama-3.1-8B-Instruct-Q4_K_M.gguf', 4920739200, LLAMA_FACTS, LLAMA_SHA), hw = rtx(12.0);
    const plan = planFor(m, hw);
    expect(plan.state).toBe('offer');
    expect(plan.model!.flashAttention).toEqual(expect.objectContaining({ value: undefined, emit: false }));
    const d = launchFor(m, hw, plan.model!.flashAttention);
    expect(d.input.flashAttention).toBeUndefined();
    expect(d.command).not.toContain('--flash-attn');
    // the draft's windows were judged at the same setting, so its default is the plan's window
    expect(d.contextTokens).toBe(plan.model!.window);
    // without the carried decision the later read would have launched --flash-attn on (two decisions: the defect)
    expect(launchFor(m, hw, undefined).command).toContain('--flash-attn on');
  });

  it('a plan made with a cached --help that takes --flash-attn: launched with --flash-attn on, at the plan\'s window', () => {
    const m = libModel('Qwen3.5-9B-Q4_K_M.gguf', 5680522464, Q9_FACTS), hw = rtx(12.0);
    const plan = planFor(m, hw, CAPS);
    expect(plan.model!.flashAttention).toEqual({ value: 'on', emit: true });
    const d = launchFor(m, hw, plan.model!.flashAttention);
    expect(d.input.flashAttention).toBe('on');
    expect(d.command).toContain('--flash-attn on');
    expect(d.command).toContain(`-c ${d.contextTokens}`);
    expect(d.contextTokens).toBe(plan.model!.window);
    const judged = windowLadder({ bytes: m.bytes, facts: m.header!.facts, card: fitCards(hw)[0]!, hw, flashAttention: 'on' });
    expect(plan.model!.window).toBe(judged.chosen);
  });

  it('the owner\'s chosen window is kept: the plan carries it, and the decision does not move it', () => {
    const m = libModel('Qwen3.5-9B-Q4_K_M.gguf', 5680522464, Q9_FACTS), hw = rtx(12.0);
    const lib = library(m), folders = oneClickFolders({ home: 'C:\\Users\\you', library: lib, engines: ENGINES });
    const plan = planOneClick({ hardware: hw, catalog: EMPTY_CATALOG, engines: ENGINES, detection: DETECTION, library: lib, profiles: PROFILES, folders, space: { models: { path: folders.models, read: 'C:\\', drive: 'D:', freeBytes: 400 * GIB }, engines: { path: folders.engines, read: 'C:\\', drive: 'D:', freeBytes: 400 * GIB } }, choice: { model: `file:${m.id}`, window: 131072 } });
    // 131,072 is "tight, may spill" here: offered and kept when the owner asks for it, never chosen by default
    expect(plan.model!.window).toBe(131072);
    expect(plan.model!.windowDefault).toBe(65536);
    expect(plan.model!.windows.find((w) => w.tokens === 131072)).toMatchObject({ fits: true, tight: true });
  });
});