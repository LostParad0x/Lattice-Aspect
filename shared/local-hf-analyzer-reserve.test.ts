import { describe, expect, it } from 'vitest';
import type { GpuFact, HardwareProfile } from './local-hardware.js';
import type { GgufFacts } from './local-models.js';
import { analyzeHuggingFaceRepo, type HfRepoInspection } from './local-hf-analyzer.js';
import { parseGgufHeader } from '../server/local/gguf.js';

/**
 * The Hugging Face analyzer on the reserve case (review 2026-11-24, L1 and L2): it chooses a quant against the budget its
 * own window verdict judges with (the 1.2 GiB display reserve and the window term, only on an NVIDIA card driving a Windows
 * display), and it plans flash attention from the build's cached --help so the measured runs of the exact file can match.
 */

const GIB = 1024 ** 3, MIB = 1024 ** 2, SHA = 'a'.repeat(40);
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const gstr = (s: string) => { const b = Buffer.from(s); return Buffer.concat([u64(b.length), b]); };
const facts = (kv: Array<[string, 'u32' | 'str', number | string]>): GgufFacts => {
  const r = parseGgufHeader(Buffer.concat([Buffer.from('GGUF'), u32(3), u64(0), u64(kv.length), ...kv.flatMap(([k, t, v]) => [gstr(k), t === 'u32' ? Buffer.concat([u32(4), u32(v as number)]) : Buffer.concat([u32(8), gstr(v as string)])])]));
  if (r.kind !== 'ok') throw new Error('bad header fixture');
  return r.facts;
};
const LLAMA = facts([['general.architecture', 'str', 'llama'], ['general.name', 'str', 'Llama 3.1 8B'], ['general.file_type', 'u32', 15], ['llama.context_length', 'u32', 131072], ['llama.block_count', 'u32', 32], ['llama.attention.head_count', 'u32', 32], ['llama.attention.head_count_kv', 'u32', 8], ['llama.attention.key_length', 'u32', 128], ['llama.attention.value_length', 'u32', 128]]);
const hw = (vendor: 'nvidia' | 'amd', freeGiB: number): HardwareProfile => {
  const g: GpuFact = {
    id: vendor === 'nvidia' ? 'nv-2702' : 'amd-7551', name: vendor === 'nvidia' ? 'NVIDIA GeForce RTX 4080 SUPER' : 'AMD Radeon AI PRO R9700', vendor, vendorId: vendor === 'nvidia' ? '10de' : '1002', deviceId: vendor === 'nvidia' ? '2702' : '7551', driver: null,
    integrated: { value: false, source: 'vulkaninfo' }, drivesDisplay: { value: true, source: 'display-config' },
    dedicatedTotalBytes: { value: 16376 * MIB, source: 'nvidia-smi' }, dedicatedUsedBytes: { value: 16376 * MIB - Math.round(freeGiB * GIB), source: 'nvidia-smi' }, dedicatedFreeBytes: { value: Math.round(freeGiB * GIB), source: 'nvidia-smi' },
  };
  return { at: 'x', tookMs: 1, platform: 'win32', gpus: [g], left: [], memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 30 * GIB, source: 'node-os' } }, routes: [{ name: 'Vulkan', state: 'available', evidence: 'x', source: 'system32' }], sources: [], notes: [] };
};

describe('Hugging Face analyzer on the reserve case', () => {
  it('chooses the quant against the display reserve and the window term on an NVIDIA display card, and not elsewhere', () => {
    // 12.0 GiB free, 32,768 tokens (4.0 GiB of KV): without the reserve the budget is 12.0 - 4.0 - 1.0 = 7.0 GiB (Q5_K_M,
    // 6.0 GiB, fits); with it 12.0 - 1.2 - 0.06 - 4.0 - 1.0 = 5.74 GiB, so Q4_K_M (4.9 GiB)
    const insp: HfRepoInspection = {
      repo: 'org/Llama-3.1-8B-GGUF', sha: SHA, pipelineTag: 'text-generation', libraryName: 'gguf', licence: 'llama3.1',
      siblings: [{ path: 'Llama-3.1-8B-Q5_K_M.gguf', bytes: Math.round(6.0 * GIB) }, { path: 'Llama-3.1-8B-Q4_K_M.gguf', bytes: Math.round(4.9 * GIB) }],
      ggufHeader: LLAMA,
    };
    const onNvidia = analyzeHuggingFaceRepo(insp, hw('nvidia', 12.0), [], { gpuId: 'nv-2702', requestedContextTokens: 32768, contextWindows: [32768] });
    expect(onNvidia.recommendedQuantization).toBe('Q4_K_M');
    const onAmd = analyzeHuggingFaceRepo(insp, hw('amd', 12.0), [], { gpuId: 'amd-7551', requestedContextTokens: 32768, contextWindows: [32768] });
    expect(onAmd.recommendedQuantization).toBe('Q5_K_M');
  });

  it('plans flash attention from the cached --help: the A3 hold of this exact file speaks only when the build takes --flash-attn', () => {
    const sha = 'b3bdbf23b47d7e6bb791c99b206deb169cd5a96362a9e3399028df2faacdc506';
    const insp: HfRepoInspection = {
      repo: 'bartowski/Meta-Llama-3.1-8B-Instruct-GGUF', sha: SHA, pipelineTag: 'text-generation', libraryName: 'gguf', licence: 'llama3.1',
      siblings: [{ path: 'Llama-3.1-8B-Instruct-Q4_K_M.gguf', bytes: 4920739200, sha256: sha }], ggufHeader: LLAMA,
    };
    const at = (capabilities?: { flashAttention: boolean }) => analyzeHuggingFaceRepo(insp, hw('nvidia', 11.263), [], { gpuId: 'nv-2702', requestedContextTokens: 32768, contextWindows: [32768], ...(capabilities ? { capabilities } : {}) }).contextAssessments[0]!;
    const read = at({ flashAttention: true });
    expect(read).toMatchObject({ hardwareFit: 'gpu-resident', evidenceLevel: 2, estimatedVramGiB: 8.95 });
    expect(read.tight).toBeUndefined();
    // unread: no -fa on run matches; the estimate leaves 0.42 GiB -> tight, may spill
    expect(at()).toMatchObject({ hardwareFit: 'gpu-resident', tight: true, label: 'Tight, may spill' });
  });
});
