import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { testApp, call, NO_PAGE_KEY } from './helpers.js';
import { parseGgufHeader, readGgufHeader } from '../local/gguf.js';
import { ModelLibrary, offeredSha256, type DriveSpace } from '../local/models.js';
import { modelFit, fileNameProblem, urlProblem, type GgufFacts } from '../../shared/local-models.js';
import type { HardwareProfile } from '../../shared/local-hardware.js';
import type { ProfileView } from '../../shared/local-profiles.js';

/**
 * The model manager (upgrade plan 4.3, 2026-11-10). Every file is written under a temporary folder this test made. Every
 * download comes from a stand-in HTTP server on 127.0.0.1 that this test starts, serving a few hundred kilobytes of
 * fixture bytes, and closes in afterEach; nothing reaches the network, and no model server is started.
 */

const GIB = 1024 ** 3;
const dirs: string[] = [];
const servers: http.Server[] = [];
const libraries: ModelLibrary[] = [];

afterEach(async () => {
  for (const l of libraries.splice(0)) await l.shutdown().catch(() => undefined);
  for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise<void>(r => s.close(() => r())); }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch { /* left for the OS */ } }
});

function tmp(): string {
  const d = fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'mm-'));
  dirs.push(d);
  return d;
}

// ------------------------------------------------------------------------------------------------ GGUF fixtures

const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n: number | bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const gstr = (s: string) => { const b = Buffer.from(s, 'utf8'); return Buffer.concat([u64(b.length), b]); };
type Kind = 'u32' | 'u64' | 'str' | 'u32[]' | 'bool[]' | 'str[]' | 'f32';
function value(kind: Kind, v: unknown): Buffer {
  switch (kind) {
    case 'u32': return Buffer.concat([u32(4), u32(v as number)]);
    case 'u64': return Buffer.concat([u32(10), u64(v as number)]);
    case 'f32': { const b = Buffer.alloc(4); b.writeFloatLE(v as number); return Buffer.concat([u32(6), b]); }
    case 'str': return Buffer.concat([u32(8), gstr(v as string)]);
    case 'u32[]': return Buffer.concat([u32(9), u32(4), u64((v as number[]).length), ...(v as number[]).map(u32)]);
    case 'bool[]': return Buffer.concat([u32(9), u32(7), u64((v as boolean[]).length), Buffer.from((v as boolean[]).map(b => b ? 1 : 0))]);
    default: return Buffer.concat([u32(9), u32(8), u64((v as string[]).length), ...(v as string[]).map(gstr)]);
  }
}
function gguf(o: { magic?: string; version?: number; kv?: Array<[string, Kind, unknown]>; tensors?: Array<{ name: string; dims: number[] }> } = {}): Buffer {
  const kv = o.kv ?? [], tensors = o.tensors ?? [];
  return Buffer.concat([
    Buffer.from(o.magic ?? 'GGUF'), u32(o.version ?? 3), u64(tensors.length), u64(kv.length),
    ...kv.flatMap(([k, kind, v]) => [gstr(k), value(kind, v)]),
    ...tensors.flatMap(t => [gstr(t.name), u32(t.dims.length), ...t.dims.map(d => u64(d)), u32(12), u64(0)]),
  ]);
}
/** A small llama-shaped header: 2 layers, 4 heads, 2 KV heads, 64 wide (16 per head), a 1,000-token vocabulary. */
const LLAMA_KV: Array<[string, Kind, unknown]> = [
  ['general.architecture', 'str', 'llama'], ['general.name', 'str', 'Tiny Test'], ['general.size_label', 'str', '2K'], ['general.file_type', 'u32', 15],
  ['llama.context_length', 'u32', 4096], ['llama.block_count', 'u32', 2], ['llama.embedding_length', 'u32', 64], ['llama.attention.head_count', 'u32', 4],
  ['llama.attention.head_count_kv', 'u32', 2], ['llama.rope.freq_base', 'f32', 10000], ['tokenizer.ggml.tokens', 'str[]', Array.from({ length: 1000 }, (_, i) => `tok${i}`)],
];
const LLAMA_TENSORS = [{ name: 'token_embd.weight', dims: [64, 1000] }, { name: 'blk.0.attn_q.weight', dims: [64, 64] }, { name: 'output_norm.weight', dims: [64] }];
const PARAMS = 64 * 1000 + 64 * 64 + 64;

describe('GGUF headers', () => {
  it('reads the architecture, parameter count, quantisation, window and layer facts, skipping the vocabulary', () => {
    const buf = gguf({ kv: LLAMA_KV, tensors: LLAMA_TENSORS });
    const r = parseGgufHeader(buf, { fileSize: buf.length + 4096 });
    expect(r.kind).toBe('ok');
    const f = (r as { facts: GgufFacts }).facts;
    expect(f).toMatchObject({ version: 3, architecture: 'llama', name: 'Tiny Test', sizeLabel: '2K', parameters: PARAMS, quantization: 'Q4_K_M', quantSource: 'header', contextLength: 4096, layers: 2, kvHeads: 2, keyLength: 16, valueLength: 16, tensorCount: 3, headerBytes: buf.length });
  });

  it('takes per-layer KV heads as their sum over the layers, and the quantisation from the name when the header has none', () => {
    const buf = gguf({ kv: [['general.architecture', 'str', 'hybrid'], ['hybrid.block_count', 'u32', 3], ['hybrid.attention.head_count', 'u32', 8], ['hybrid.attention.head_count_kv', 'u32[]', [2, 0, 4]], ['hybrid.attention.key_length', 'u32', 128], ['hybrid.attention.value_length', 'u32', 64]] });
    const r = parseGgufHeader(buf, { fileName: 'hybrid-7b-Q5_K_M.gguf' });
    const f = (r as { facts: GgufFacts }).facts;
    expect(f).toMatchObject({ layers: 3, kvHeads: 2, keyLength: 128, valueLength: 64, quantization: 'Q5_K_M', quantSource: 'file name', parameters: null });
    expect(f.notes.join(' ')).toMatch(/differ by layer/);
  });

  it('keeps an MTP head\'s nextn_predict_layers when the header names one (cockpit plan C7), and nothing when it does not', () => {
    const mtp = (parseGgufHeader(gguf({ kv: [...LLAMA_KV, ['llama.nextn_predict_layers', 'u32', 1]], tensors: LLAMA_TENSORS })) as { facts: GgufFacts }).facts;
    expect(mtp.mtpLayers).toBe(1);
    const plain = (parseGgufHeader(gguf({ kv: LLAMA_KV, tensors: LLAMA_TENSORS })) as { facts: GgufFacts }).facts;
    expect('mtpLayers' in plain).toBe(false);
    expect('sliding' in plain).toBe(false);
  });

  it('C3: applies sliding-window KV ONLY for explicit sliding_window_pattern, gemma4, and gpt-oss; holds unmeasured architectures as full attention', () => {
    // Gemma 4 26B A4B exact header from C2-gemma4-26b-a4b-128k
    const g4 = (parseGgufHeader(gguf({
      kv: [
        ['general.architecture', 'str', 'gemma4'], ['gemma4.block_count', 'u32', 30], ['gemma4.context_length', 'u32', 262144],
        ['gemma4.attention.head_count', 'u32', 16], ['gemma4.attention.head_count_kv', 'u32[]', Array.from({ length: 30 }, (_, i) => (i + 1) % 6 === 0 ? 2 : 8)],
        ['gemma4.attention.key_length', 'u32', 512], ['gemma4.attention.value_length', 'u32', 512],
        ['gemma4.attention.key_length_swa', 'u32', 256], ['gemma4.attention.value_length_swa', 'u32', 256],
        ['gemma4.attention.sliding_window', 'u32', 1024], ['gemma4.attention.shared_kv_layers', 'u32', 0],
        ['gemma4.attention.sliding_window_pattern', 'bool[]', Array.from({ length: 30 }, (_, i) => (i + 1) % 6 !== 0)],
      ],
    })) as { facts: GgufFacts }).facts;
    expect(g4.sliding).toEqual({
      window: 1024, fullLayers: 5, fullKvHeads: 2, fullKeyLength: 512, fullValueLength: 512,
      slidingLayers: 25, slidingKvHeads: 8, slidingKeyLength: 256, slidingValueLength: 256,
    });

    // Gemma 4 with shared_kv_layers > 0 excludes the top shared layers
    const g4Shared = (parseGgufHeader(gguf({
      kv: [
        ['general.architecture', 'str', 'gemma4'], ['gemma4.block_count', 'u32', 12],
        ['gemma4.attention.head_count', 'u32', 8], ['gemma4.attention.head_count_kv', 'u32', 4],
        ['gemma4.attention.key_length', 'u32', 256], ['gemma4.attention.value_length', 'u32', 256],
        ['gemma4.attention.sliding_window', 'u32', 512], ['gemma4.attention.shared_kv_layers', 'u32', 6],
        ['gemma4.attention.sliding_window_pattern', 'bool[]', Array.from({ length: 12 }, (_, i) => (i + 1) % 6 !== 0)],
      ],
    })) as { facts: GgufFacts }).facts;
    expect(g4Shared.sliding).toMatchObject({ fullLayers: 1, slidingLayers: 5 });

    // Explicit integer sliding_window_pattern in header is honoured
    const explicitPattern = (parseGgufHeader(gguf({
      kv: [
        ['general.architecture', 'str', 'gemma3'], ['gemma3.block_count', 'u32', 48], ['gemma3.attention.head_count', 'u32', 16],
        ['gemma3.attention.head_count_kv', 'u32', 8], ['gemma3.attention.key_length', 'u32', 256], ['gemma3.attention.value_length', 'u32', 256],
        ['gemma3.attention.sliding_window', 'u32', 1024], ['gemma3.attention.sliding_window_pattern', 'u32', 6],
      ],
    })) as { facts: GgufFacts }).facts;
    expect(explicitPattern.sliding).toMatchObject({ window: 1024, fullLayers: 8, slidingLayers: 40 });

    // gpt-oss real header uses hyphenated general.architecture = "gpt-oss" (24L, 8 KV, 64+64, sliding_window = 128)
    const gptoss = (parseGgufHeader(gguf({
      kv: [
        ['general.architecture', 'str', 'gpt-oss'], ['gpt-oss.block_count', 'u32', 24], ['gpt-oss.attention.head_count', 'u32', 64],
        ['gpt-oss.attention.head_count_kv', 'u32', 8], ['gpt-oss.attention.key_length', 'u32', 64], ['gpt-oss.attention.value_length', 'u32', 64],
        ['gpt-oss.attention.sliding_window', 'u32', 128],
      ],
    })) as { facts: GgufFacts }).facts;
    expect(gptoss.sliding).toMatchObject({ window: 128, fullLayers: 12, slidingLayers: 12 });

    // Unmeasured architectures WITHOUT an explicit sliding_window_pattern are held as full attention (no sliding cap)
    for (const arch of ['gemma2', 'gemma3', 'gemma3n', 'cohere2', 'olmo2', 'olmoe', 'mistral', 'mistral3', 'phi3', 'qwen2', 'qwen2moe']) {
      const held = (parseGgufHeader(gguf({
        kv: [
          ['general.architecture', 'str', arch], [`${arch}.block_count`, 'u32', 32], [`${arch}.attention.head_count`, 'u32', 32],
          [`${arch}.attention.head_count_kv`, 'u32', 8], [`${arch}.attention.key_length`, 'u32', 128], [`${arch}.attention.value_length`, 'u32', 128],
          [`${arch}.attention.sliding_window`, 'u32', 4096],
        ],
      })) as { facts: GgufFacts }).facts;
      expect(held.sliding, `${arch} must stay full-attention until measured`).toBeUndefined();
    }
  });

  it('asks for more of a file it has only the start of, and calls a file that ends inside its header truncated', () => {
    const buf = gguf({ kv: LLAMA_KV, tensors: LLAMA_TENSORS });
    expect(parseGgufHeader(buf.subarray(0, 40), { fileSize: buf.length })).toMatchObject({ kind: 'need-more' });
    const cut = buf.subarray(0, Math.floor(buf.length / 2));
    expect(parseGgufHeader(cut, { fileSize: cut.length })).toMatchObject({ kind: 'bad', state: 'truncated' });
    expect(parseGgufHeader(Buffer.from('GG'), { fileSize: 2 })).toMatchObject({ kind: 'bad', state: 'truncated' });
  });

  it('refuses a file without the GGUF mark, version 1, a big-endian file and implausible counts', () => {
    expect(parseGgufHeader(gguf({ magic: 'GGML', kv: LLAMA_KV }))).toMatchObject({ kind: 'bad', state: 'not-gguf' });
    expect(parseGgufHeader(Buffer.from('PK\u0003\u0004 not a model at all'))).toMatchObject({ kind: 'bad', state: 'not-gguf' });
    expect(parseGgufHeader(gguf({ version: 1 }))).toMatchObject({ kind: 'bad', state: 'unsupported', reason: expect.stringMatching(/version 1/) });
    const be = gguf(); be.writeUInt32BE(3, 4);
    expect(parseGgufHeader(be)).toMatchObject({ kind: 'bad', state: 'unsupported', reason: expect.stringMatching(/big-endian/) });
    const lots = Buffer.concat([Buffer.from('GGUF'), u32(3), u64(2n ** 40n), u64(0)]);
    expect(parseGgufHeader(lots)).toMatchObject({ kind: 'bad', state: 'unsupported' });
  });

  it('never reads past its cap: a header larger than the cap, and a text value claiming more than the cap, are oversized', () => {
    const buf = gguf({ kv: LLAMA_KV, tensors: LLAMA_TENSORS });
    expect(parseGgufHeader(buf, { cap: 1024 })).toMatchObject({ kind: 'bad', state: 'oversized' });
    const huge = Buffer.concat([Buffer.from('GGUF'), u32(3), u64(0), u64(1), gstr('general.name'), u32(8), u64(2n ** 40n)]);
    expect(parseGgufHeader(huge, { fileSize: 10 * GIB })).toMatchObject({ kind: 'bad', state: 'oversized', reason: expect.stringMatching(/text value/) });
    const bigList = Buffer.concat([Buffer.from('GGUF'), u32(3), u64(0), u64(1), gstr('tokenizer.ggml.scores'), u32(9), u32(6), u64(900_000)]);
    expect(parseGgufHeader(bigList, { cap: 1024 * 1024, fileSize: 10 * GIB })).toMatchObject({ kind: 'bad', state: 'oversized' });
  });

  it('reads from disk only the header, within the cap, and says why a file could not be read', async () => {
    const dir = tmp(), file = path.join(dir, 'tiny-Q4_K_M.gguf'), header = gguf({ kv: LLAMA_KV, tensors: LLAMA_TENSORS });
    fs.writeFileSync(file, Buffer.concat([header, Buffer.alloc(3 * 1024 * 1024, 7)]));
    const r = await readGgufHeader(file);
    expect(r).toMatchObject({ state: 'read', facts: { architecture: 'llama', parameters: PARAMS } });
    expect(r.readBytes).toBeLessThanOrEqual(1024 * 1024);
    fs.writeFileSync(path.join(dir, 'cut.gguf'), header.subarray(0, header.length - 20));
    expect(await readGgufHeader(path.join(dir, 'cut.gguf'))).toMatchObject({ state: 'truncated' });
    expect(await readGgufHeader(file, { cap: 512 })).toMatchObject({ state: 'oversized', readBytes: 512 });
    expect(await readGgufHeader(path.join(dir, 'missing.gguf'))).toMatchObject({ state: 'unreadable', reason: expect.stringMatching(/ENOENT/) });
  });
});

// ------------------------------------------------------------------------------------------------ does it fit

type Card = { name: string; total: number | null; free: number | null; integrated?: boolean };
function hardware(cards: Card[], sysFree: number | null): HardwareProfile {
  return {
    at: new Date().toISOString(), tookMs: 1, platform: 'win32', left: [], routes: [], sources: [], notes: [],
    gpus: cards.map((c, i) => ({ id: `card-${i}`, name: c.name, vendor: 'other', vendorId: null, deviceId: null, driver: null, integrated: { value: c.integrated ?? false, source: 'name' },
      dedicatedTotalBytes: { value: c.total, source: c.total === null ? 'none' : 'dxgi-registry' }, dedicatedUsedBytes: { value: null, source: 'none' }, dedicatedFreeBytes: { value: c.free, source: c.free === null ? 'none' : 'gpu-counters' } })),
    memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: sysFree, source: sysFree === null ? 'none' : 'node-os' } },
  };
}
/** 32 layers × 8 KV heads × (128 + 128) × 2 bytes = 128 KiB per token: 1 GiB at 8,192 tokens. */
const ARCH = { layers: 32, kvHeads: 8, keyLength: 128, valueLength: 128 };

describe('Does it fit (an estimate)', () => {
  it('fits in one card\'s memory, with its arithmetic and what it is based on', () => {
    const f = modelFit({ bytes: 8 * GIB, arch: ARCH, contextLength: 32768 }, hardware([{ name: 'Card A', total: 24 * GIB, free: 20 * GIB }], 32 * GIB));
    expect(f).toMatchObject({ estimate: true, verdict: 'one-card', contextTokens: 8192, contextUnknown: false, needBytes: 9 * GIB });
    expect(f.lines.join(' ')).toMatch(/KV cache = 8,192 tokens × 32 layers × 8 KV heads/);
    expect(f.basedOn.join(' ')).toMatch(/size on disk, 8\.0 GiB/);
    expect(f.basedOn.join(' ')).toMatch(/GGUF header: 32 layers/);
    expect(f.basedOn.join(' ')).toMatch(/Card A, free video memory/);
    expect(f.basedOn.join(' ')).toMatch(/margin of 1\.0 GiB per card/);
    expect(f.cannotKnow.join(' ')).toMatch(/Speed/);
  });

  it('fits only across cards when no one card has the room', () => {
    const f = modelFit({ bytes: 18 * GIB, arch: ARCH }, hardware([{ name: 'Card A', total: 16 * GIB, free: 12 * GIB }, { name: 'Card B', total: 16 * GIB, free: 12 * GIB }], 32 * GIB));
    expect(f.verdict).toBe('across-cards');
    expect(f.headline).toMatch(/split across/);
  });

  it('fits only with part on the processor when system RAM can hold the rest, keeping a reserve', () => {
    const f = modelFit({ bytes: 14 * GIB, arch: ARCH }, hardware([{ name: 'Card A', total: 8 * GIB, free: 8 * GIB }], 32 * GIB));
    expect(f.verdict).toBe('part-on-processor');
    expect(f.headline).toMatch(/part of it on the processor/);
    expect(f.basedOn.join(' ')).toMatch(/keeping 2\.0 GiB for Windows/);
  });

  it('does not fit when even system RAM is short', () => {
    const f = modelFit({ bytes: 40 * GIB, arch: ARCH }, hardware([{ name: 'Card A', total: 8 * GIB, free: 8 * GIB }], 4 * GIB));
    expect(f.verdict).toBe('no');
    expect(f.headline).toMatch(/Unlikely to fit/);
  });

  it('with only the processor\'s own graphics, runs on the processor alone, or does not fit', () => {
    const igpu = [{ name: 'Processor graphics', total: 2 * GIB, free: null, integrated: true }];
    const yes = modelFit({ bytes: 5 * GIB, arch: ARCH }, hardware(igpu, 32 * GIB));
    expect(yes.verdict).toBe('processor-only');
    expect(yes.lines.join(' ')).toMatch(/left out: it is the processor's own graphics/);
    expect(modelFit({ bytes: 5 * GIB, arch: ARCH }, hardware(igpu, 4 * GIB)).verdict).toBe('no');
    expect(modelFit({ bytes: 5 * GIB, arch: ARCH }, hardware([], null)).verdict).toBe('unknown');
  });

  it('says unknown without hardware or a size, flags an unknown context, and marks a total standing in for free memory', () => {
    expect(modelFit({ bytes: 5 * GIB }, undefined)).toMatchObject({ verdict: 'unknown', estimate: true });
    expect(modelFit({ bytes: null }, hardware([{ name: 'A', total: 24 * GIB, free: 20 * GIB }], 8 * GIB)).verdict).toBe('unknown');
    const noArch = modelFit({ bytes: 5 * GIB }, hardware([{ name: 'A', total: 24 * GIB, free: 20 * GIB }], 8 * GIB));
    expect(noArch).toMatchObject({ verdict: 'one-card', contextUnknown: true });
    expect(noArch.basedOn.join(' ')).toMatch(/context's memory is not counted/);
    const total = modelFit({ bytes: 5 * GIB, arch: ARCH }, hardware([{ name: 'A', total: 24 * GIB, free: null }], 8 * GIB));
    expect(total.basedOn.join(' ')).toMatch(/total \(free not known\)/);
  });

  it('keeps the window within the model\'s own most, and never promises speed', () => {
    const f = modelFit({ bytes: 1 * GIB, arch: ARCH, contextLength: 4096 }, hardware([{ name: 'A', total: 24 * GIB, free: 20 * GIB }], 8 * GIB), { contextTokens: 100_000 });
    expect(f.contextTokens).toBe(4096);
    expect(f.lines[0]).toMatch(/more than the 4,096 tokens/);
    for (const v of [f, modelFit({ bytes: 14 * GIB, arch: ARCH }, hardware([{ name: 'A', total: 8 * GIB, free: 8 * GIB }], 32 * GIB))]) expect(v.headline).not.toMatch(/fast|tokens per second|tok\/s/i);
  });
});

// ------------------------------------------------------------------------------------------------ the library

const DRIVE: DriveSpace = { freeBytes: 500 * GIB, totalBytes: 1000 * GIB };
function library(dataDir: string, more: Partial<ConstructorParameters<typeof ModelLibrary>[0]> = {}) {
  const l = new ModelLibrary({ dataDir, drive: async () => DRIVE, allowLoopbackHttp: true, ...more });
  libraries.push(l);
  return l;
}
const view = (id: string, name: string, model: string, state: ProfileView['state'] = 'stopped', extraArgs: string[] = []): ProfileView =>
  ({ profile: { id, name, backend: 'llama-cpp', model, port: 9100, extraArgs, leaveRunning: false, startTimeoutSec: 60 }, backendLabel: 'llama.cpp server', startable: true, state });

describe('The library', () => {
  it('has no folder until one is added, refuses bad folders, and keeps the list across a restart without touching files', () => {
    const data = path.join(tmp(), 'data'), models = tmp();
    const lib = library(data);
    expect(lib.list()).toEqual([]);
    expect(() => lib.addFolder('relative\\models')).toThrow(/full path/);
    expect(() => lib.addFolder(path.join(models, 'nope'))).toThrow(/not a folder that exists/);
    lib.addFolder(models);
    expect(() => lib.addFolder(models)).toThrow(/already in the library/);
    fs.mkdirSync(path.join(models, 'inner'));
    expect(() => lib.addFolder(path.join(models, 'inner'))).toThrow(/inside/);
    expect(library(data).list()).toEqual([models]);
    fs.writeFileSync(path.join(models, 'keep.gguf'), 'x');
    lib.removeFolder(models);
    expect(lib.list()).toEqual([]);
    expect(fs.existsSync(path.join(models, 'keep.gguf'))).toBe(true);
  });

  it('lists each model with its size, header facts and the profiles that name it; groups split files; totals each folder', async () => {
    const data = path.join(tmp(), 'data'), root = tmp();
    const a = path.join(root, 'tiny-Q4_K_M.gguf');
    fs.writeFileSync(a, Buffer.concat([gguf({ kv: LLAMA_KV, tensors: LLAMA_TENSORS }), Buffer.alloc(4000, 1)]));
    fs.mkdirSync(path.join(root, 'pub', 'repo'), { recursive: true });
    const p1 = path.join(root, 'pub', 'repo', 'big-00001-of-00002.gguf'), p2 = path.join(root, 'pub', 'repo', 'big-00002-of-00002.gguf');
    fs.writeFileSync(p1, gguf({ kv: [...LLAMA_KV, ['split.count', 'u32', 2]], tensors: [LLAMA_TENSORS[0]!] }));
    fs.writeFileSync(p2, gguf({ kv: [['split.count', 'u32', 2]], tensors: [LLAMA_TENSORS[1]!] }));
    fs.writeFileSync(path.join(root, 'mmproj-tiny-f16.gguf'), gguf({ kv: [['general.architecture', 'str', 'clip'], ['general.type', 'str', 'mmproj']] }));
    fs.writeFileSync(path.join(root, 'broken.gguf'), 'not a gguf at all');
    fs.writeFileSync(path.join(root, 'weights.safetensors'), Buffer.alloc(1000));
    fs.writeFileSync(path.join(root, 'README.md'), 'hello');
    const used = [view('aaaa0001', 'Tiny on llama.cpp', a, 'running'), view('aaaa0002', 'Big', p1, 'stopped', [`--mmproj=${path.join(root, 'mmproj-tiny-f16.gguf')}`])];
    const lib = library(data, { profiles: () => used });
    lib.addFolder(root);
    const r = await lib.report();
    expect(r.folders).toHaveLength(1);
    const f = r.folders[0]!;
    expect(f).toMatchObject({ path: root, state: 'ok', modelCount: 5, fileCount: 7, drive: { freeBytes: DRIVE.freeBytes, totalBytes: DRIVE.totalBytes } });
    expect(f.folderBytes).toBe([a, p1, p2, path.join(root, 'mmproj-tiny-f16.gguf'), path.join(root, 'broken.gguf'), path.join(root, 'weights.safetensors'), path.join(root, 'README.md')].reduce((s, x) => s + fs.statSync(x).size, 0));
    const tiny = r.models.find(m => m.fileName === 'tiny-Q4_K_M.gguf')!;
    expect(tiny).toMatchObject({ format: 'gguf', role: 'model', bytes: fs.statSync(a).size, header: { state: 'read', facts: { architecture: 'llama', parameters: PARAMS, quantization: 'Q4_K_M', contextLength: 4096 } }, usedBy: [{ profileId: 'aaaa0001', name: 'Tiny on llama.cpp', state: 'running' }] });
    const big = r.models.find(m => m.fileName === 'big-00001-of-00002.gguf')!;
    expect(big).toMatchObject({ parts: { found: 2, expected: 2 }, bytes: fs.statSync(p1).size + fs.statSync(p2).size, header: { facts: { parameters: 64 * 1000 + 64 * 64 } }, usedBy: [{ profileId: 'aaaa0002' }] });
    expect(r.models.find(m => m.fileName.startsWith('mmproj'))).toMatchObject({ role: 'projector', usedBy: [{ profileId: 'aaaa0002' }] });
    expect(r.models.find(m => m.fileName === 'broken.gguf')).toMatchObject({ header: { state: 'not-gguf' } });
    expect(r.models.find(m => m.fileName === 'weights.safetensors')).toMatchObject({ format: 'safetensors', header: null });
    expect(f.modelBytes).toBe(r.models.reduce((s, m) => s + m.bytes, 0));
    // a missing part: one entry, its count unknown and said
    fs.unlinkSync(p2);
    const again = await lib.report(true);
    expect(again.models.find(m => m.fileName === 'big-00001-of-00002.gguf')).toMatchObject({ parts: { found: 1, expected: 2 }, header: { facts: { parameters: null } } });
  });

  it('says a folder that went missing, and a drive whose space cannot be read', async () => {
    const data = path.join(tmp(), 'data'), root = tmp();
    const lib = library(data, { drive: async () => null });
    lib.addFolder(root);
    fs.rmSync(root, { recursive: true, force: true });
    const r = await lib.report(true);
    expect(r.folders[0]).toMatchObject({ state: 'missing', drive: { freeBytes: null, note: expect.stringMatching(/could not be read/) } });
  });
});

// ------------------------------------------------------------------------------------------------ the download

const BODY = Buffer.concat([gguf({ kv: LLAMA_KV, tensors: LLAMA_TENSORS }), Buffer.from(Array.from({ length: 300_000 }, (_, i) => (i * 31) & 0xff))]);
const SHA = createHash('sha256').update(BODY).digest('hex');
interface Route { body?: Buffer; cutFirstAt?: { bytes: number; part: string }; slowMs?: number; chunk?: number; linkedSha?: string; noLength?: boolean; redirect?: string; ignoreRange?: boolean }
interface Seen { path: string; range?: string; ifRange?: string }

async function standin(routes: Record<string, Route>): Promise<{ url: (p: string) => string; seen: Seen[] }> {
  const seen: Seen[] = [], cut = new Set<string>();
  const server = http.createServer((req, res) => {
    const p = req.url ?? '/', r = routes[p];
    seen.push({ path: p, ...(req.headers.range ? { range: req.headers.range } : {}), ...(req.headers['if-range'] ? { ifRange: String(req.headers['if-range']) } : {}) });
    if (!r) { res.writeHead(404).end(); return; }
    if (r.redirect) { res.writeHead(302, { location: r.redirect, ...(r.linkedSha ? { 'x-linked-etag': `"${r.linkedSha}"` } : {}) }).end(); return; }
    const all = r.body ?? BODY, m = r.ignoreRange ? null : /^bytes=(\d+)-$/.exec(req.headers.range ?? ''), start = m ? Number(m[1]) : 0, body = all.subarray(start);
    const headers: Record<string, string | number> = { etag: '"v1"', 'content-type': 'application/octet-stream', ...(r.noLength ? {} : { 'content-length': body.length }), ...(r.linkedSha ? { 'x-linked-etag': `"${r.linkedSha}"` } : {}) };
    if (m) res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${all.length - 1}/${all.length}` }); else res.writeHead(200, headers);
    if (r.cutFirstAt && !cut.has(p)) {
      cut.add(p);
      const { bytes, part } = r.cutFirstAt;
      // A socket write only means the server sent the chunk. These two tests
      // need a real Range request, so wait for the client to save some bytes.
      const until = Date.now() + 5000;
      const interrupt = () => {
        if (res.destroyed) return;
        if ((fs.statSync(part, { throwIfNoEntry: false })?.size ?? 0) > 0 || Date.now() >= until) res.socket?.destroy();
        else setTimeout(interrupt, 10);
      };
      res.write(body.subarray(0, bytes), interrupt);
      return;
    }
    if (r.slowMs) {
      const size = r.chunk ?? 8192;
      let i = 0;
      const step = () => { if (res.destroyed || res.writableEnded) return; if (i >= body.length) { res.end(); return; } res.write(body.subarray(i, i + size)); i += size; setTimeout(step, r.slowMs); };
      step();
      return;
    }
    res.end(body);
  });
  servers.push(server);
  const port = await new Promise<number>(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
  return { url: (p: string) => `http://127.0.0.1:${port}${p}`, seen };
}

async function until(test: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!test()) { if (Date.now() > end) throw new Error('timed out waiting'); await new Promise(r => setTimeout(r, 20)); }
}

function setup(more: Partial<ConstructorParameters<typeof ModelLibrary>[0]> = {}) {
  const data = path.join(tmp(), 'data'), folder = tmp();
  const lib = library(data, more);
  lib.addFolder(folder);
  return { lib, folder, target: path.join(folder, 'tiny.gguf') };
}
const leftovers = (folder: string) => fs.readdirSync(folder);

describe('Downloading a model', () => {
  it('downloads, verifies a SHA-256 you give and puts the file in place, then lists it', async () => {
    const s = await standin({ '/tiny.gguf': {} }), { lib, folder, target } = setup();
    const started = await lib.startDownload({ url: s.url('/tiny.gguf'), folder, sha256: SHA.toUpperCase() });
    expect(['downloading', 'verifying', 'done']).toContain(started.state);
    await lib.settled();
    expect(lib.download()).toMatchObject({ state: 'done', receivedBytes: BODY.length, totalBytes: BODY.length, checksum: { expected: SHA, source: 'you', actual: SHA, verified: true }, detail: expect.stringMatching(/Verified/) });
    expect(fs.readFileSync(target).equals(BODY)).toBe(true);
    expect(leftovers(folder)).toEqual(['tiny.gguf']);
    expect((await lib.report(true)).models[0]).toMatchObject({ fileName: 'tiny.gguf', header: { state: 'read', facts: { architecture: 'llama' } } });
  });

  it('resumes after a cut connection with a Range request, keeping the checksum it was given', async () => {
    const { lib, folder, target } = setup();
    const s = await standin({ '/tiny.gguf': { cutFirstAt: { bytes: 100_000, part: `${target}.part` } } });
    await lib.startDownload({ url: s.url('/tiny.gguf'), folder, sha256: SHA });
    await lib.settled();
    expect(lib.download()).toMatchObject({ state: 'failed', detail: expect.stringMatching(/kept as tiny\.gguf\.part/) });
    const part = fs.statSync(`${target}.part`).size;
    expect(part).toBeGreaterThan(0);
    expect(part).toBeLessThan(BODY.length);
    expect(fs.existsSync(target)).toBe(false);
    expect((await lib.report(true)).folders[0]!.partials).toEqual([expect.objectContaining({ fileName: 'tiny.gguf', bytes: part, totalBytes: BODY.length, url: s.url('/tiny.gguf') })]);
    await lib.startDownload({ url: s.url('/tiny.gguf'), folder });
    await lib.settled();
    expect(s.seen[1]).toMatchObject({ range: `bytes=${part}-`, ifRange: '"v1"' });
    expect(lib.download()).toMatchObject({ state: 'done', resumedFrom: part, checksum: { verified: true, actual: SHA } });
    expect(fs.readFileSync(target).equals(BODY)).toBe(true);
    expect(leftovers(folder)).toEqual(['tiny.gguf']);
  });

  it('starts the part over when the server ignores the Range request, and the checksum still holds', async () => {
    const { lib, folder, target } = setup();
    const s = await standin({ '/tiny.gguf': { cutFirstAt: { bytes: 100_000, part: `${target}.part` }, ignoreRange: true } });
    await lib.startDownload({ url: s.url('/tiny.gguf'), folder, sha256: SHA });
    await lib.settled();
    expect(fs.statSync(`${target}.part`).size).toBeGreaterThan(0);
    await lib.startDownload({ url: s.url('/tiny.gguf'), folder });
    await lib.settled();
    expect(s.seen[1]!.range).toMatch(/^bytes=\d+-$/);
    expect(lib.download()).toMatchObject({ state: 'done', resumedFrom: 0, checksum: { verified: true, actual: SHA }, detail: expect.stringMatching(/Verified/) });
    expect(fs.readFileSync(target).equals(BODY)).toBe(true);
    expect(leftovers(folder)).toEqual(['tiny.gguf']);
  });

  it.each([false, true])('keeps the original checksum even if the interrupted download saved zero bytes (changed body: %s)', async (changed) => {
    const { lib, folder, target } = setup();
    const body = Buffer.from(BODY);
    if (changed) body[body.length - 1] = body[body.length - 1]! ^ 1;
    const s = await standin({ '/tiny.gguf': { body } });
    const url = s.url('/tiny.gguf');
    fs.writeFileSync(`${target}.part`, '');
    fs.writeFileSync(`${target}.part.json`, JSON.stringify({ version: 1, url, totalBytes: BODY.length, sha256: SHA, sha256Source: 'you' }));
    await lib.startDownload({ url, folder, fileName: 'tiny.gguf' });
    await lib.settled();
    expect(s.seen).toEqual([{ path: '/tiny.gguf' }]);
    expect(lib.download()).toMatchObject({ state: changed ? 'failed' : 'done', resumedFrom: 0, checksum: { expected: SHA, source: 'you', verified: !changed } });
    expect(leftovers(folder)).toEqual(changed ? [] : ['tiny.gguf']);
  });

  it.each([0, 16384])('refuses a replacement checksum on resume and leaves the %i saved bytes intact', async (bytes) => {
    const { lib, folder, target } = setup();
    const replacement = 'e'.repeat(64);
    const s = await standin({ '/tiny.gguf': { redirect: '/file', linkedSha: replacement }, '/file': { ignoreRange: true } });
    const url = s.url('/tiny.gguf'), part = `${target}.part`;
    const note = JSON.stringify({ version: 1, url, totalBytes: BODY.length, sha256: SHA, sha256Source: 'you' });
    fs.writeFileSync(part, BODY.subarray(0, bytes));
    fs.writeFileSync(`${part}.json`, note);
    await expect(lib.startDownload({ url, folder, sha256: replacement })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(s.seen).toEqual([]);
    await expect(lib.startDownload({ url, folder })).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/differs from the one the server offers/) });
    await lib.settled();
    expect(lib.download()).toMatchObject({ state: 'failed', checksum: { expected: SHA, source: 'you', verified: null } });
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.readFileSync(part)).toEqual(BODY.subarray(0, bytes));
    expect(fs.readFileSync(`${part}.json`, 'utf8')).toBe(note);
  });

  it('a checksum mismatch leaves no file behind', async () => {
    const s = await standin({ '/tiny.gguf': {} }), { lib, folder } = setup();
    await lib.startDownload({ url: s.url('/tiny.gguf'), folder, sha256: 'a'.repeat(64) });
    await lib.settled();
    expect(lib.download()).toMatchObject({ state: 'failed', checksum: { verified: false, actual: SHA }, detail: expect.stringMatching(/isn’t the file that was published.*nothing was kept/) });
    expect(leftovers(folder)).toEqual([]);
  });

  it('uses the checksum the server offers (on a redirect), and refuses before writing when it disagrees with yours', async () => {
    const s = await standin({ '/resolve/tiny.gguf': { redirect: '/cdn/blob', linkedSha: SHA }, '/cdn/blob': {} }), { lib, folder, target } = setup();
    await lib.startDownload({ url: s.url('/resolve/tiny.gguf'), folder });
    await lib.settled();
    expect(lib.download()).toMatchObject({ state: 'done', fileName: 'tiny.gguf', checksum: { source: 'server', sourceDetail: expect.stringMatching(/x-linked-etag/), verified: true } });
    fs.unlinkSync(target);
    await expect(lib.startDownload({ url: s.url('/resolve/tiny.gguf'), folder, sha256: 'b'.repeat(64) })).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/differs from the one the server offers/) });
    expect(leftovers(folder)).toEqual([]);
  });

  it('with no checksum to compare, says plainly that the file is not verified', async () => {
    const s = await standin({ '/tiny.gguf': {} }), { lib, folder } = setup();
    await lib.startDownload({ url: s.url('/tiny.gguf'), folder });
    await lib.settled();
    expect(lib.download()).toMatchObject({ state: 'done', checksum: { expected: null, source: null, verified: null, actual: SHA }, detail: expect.stringMatching(/Not checked: no checksum was given or offered/) });
  });

  it('cancel stops it and keeps the part; discard deletes only a part Lattice Aspect kept', async () => {
    const s = await standin({ '/tiny.gguf': { slowMs: 40 } }), { lib, folder, target } = setup();
    await lib.startDownload({ url: s.url('/tiny.gguf'), folder });
    await until(() => (lib.download()?.receivedBytes ?? 0) > 0);
    const v = await lib.cancelDownload();
    expect(v).toMatchObject({ state: 'cancelled', detail: expect.stringMatching(/kept as tiny\.gguf\.part/) });
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.existsSync(`${target}.part`)).toBe(true);
    await expect(lib.cancelDownload()).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(lib.discardPartial({ folder, fileName: 'tiny.gguf' })).toEqual({ discarded: 'tiny.gguf' });
    expect(leftovers(folder)).toEqual([]);
    fs.writeFileSync(path.join(folder, 'other.gguf.part'), 'someone else\'s');
    expect(() => lib.discardPartial({ folder, fileName: 'other.gguf' })).toThrow(/no part of that name that Lattice Aspect kept/);
    expect(fs.existsSync(path.join(folder, 'other.gguf.part'))).toBe(true);
  });

  it('refuses before writing when space is short, when the file exists, and when the size is not said', async () => {
    const s = await standin({ '/tiny.gguf': {}, '/chunked.gguf': { noLength: true } });
    const short = setup({ drive: async () => ({ freeBytes: 1024 * 1024, totalBytes: GIB }) });
    await expect(short.lib.startDownload({ url: s.url('/tiny.gguf'), folder: short.folder })).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/Not enough space/) });
    expect(short.lib.download()).toMatchObject({ state: 'failed' });
    expect(leftovers(short.folder)).toEqual([]);
    const there = setup();
    fs.writeFileSync(there.target, 'mine');
    const asked = s.seen.length;
    await expect(there.lib.startDownload({ url: s.url('/tiny.gguf'), folder: there.folder })).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/never overwrites/) });
    expect(s.seen.length).toBe(asked);
    expect(fs.readFileSync(there.target, 'utf8')).toBe('mine');
    const unsized = setup();
    await expect(unsized.lib.startDownload({ url: s.url('/chunked.gguf'), folder: unsized.folder })).rejects.toMatchObject({ code: 'UNSUPPORTED', message: expect.stringMatching(/did not say how large/) });
    expect(leftovers(unsized.folder)).toEqual([]);
  });

  it('takes only https:// (loopback HTTP only where allowed), only a library folder, a .gguf name, and one download at a time', async () => {
    const s = await standin({ '/tiny.gguf': { slowMs: 40 }, '/away': { redirect: 'http://example.invalid/tiny.gguf' } });
    const strict = setup({ allowLoopbackHttp: false });
    await expect(strict.lib.startDownload({ url: s.url('/tiny.gguf'), folder: strict.folder })).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringMatching(/Only https/) });
    const { lib, folder } = setup();
    await expect(lib.startDownload({ url: 'https://user:pw@example.invalid/a.gguf', folder })).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringMatching(/sign-in/) });
    await expect(lib.startDownload({ url: s.url('/tiny.gguf'), folder: tmp() })).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringMatching(/folder of the library/) });
    await expect(lib.startDownload({ url: s.url('/tiny.gguf'), folder, fileName: '..\\evil.gguf' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(lib.startDownload({ url: s.url('/tiny.gguf'), folder, fileName: 'model.exe' })).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringMatching(/\.gguf/) });
    expect(s.seen).toHaveLength(0);
    await expect(lib.startDownload({ url: s.url('/away'), folder, fileName: 'x.gguf' })).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringMatching(/example\.invalid.*refused/) });
    expect(s.seen.map(x => x.path)).toEqual(['/away']);
    await lib.startDownload({ url: s.url('/tiny.gguf'), folder });
    await expect(lib.startDownload({ url: s.url('/tiny.gguf'), folder, fileName: 'second.gguf' })).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/One download at a time/) });
    await lib.cancelDownload();
  });

  it('nothing starts while paused; a download in flight stops when the app is paused, keeps its part and does not restart by itself', async () => {
    const s = await standin({ '/tiny.gguf': { slowMs: 40 } });
    let held: string | undefined = 'Lattice Aspect is paused (holding new work).';
    const { lib, folder, target } = setup({ pause: { holding: () => held } });
    await expect(lib.startDownload({ url: s.url('/tiny.gguf'), folder })).rejects.toMatchObject({ code: 'PAUSED' });
    expect(s.seen).toHaveLength(0);
    expect(lib.download()).toBeNull();
    held = undefined;
    await lib.startDownload({ url: s.url('/tiny.gguf'), folder });
    await until(() => (lib.download()?.receivedBytes ?? 0) > 0);
    held = 'Lattice Aspect is paused (draining).';
    await lib.settled();
    expect(lib.download()).toMatchObject({ state: 'stopped', detail: expect.stringMatching(/paused.*doesn’t start again/) });
    expect(fs.existsSync(`${target}.part`)).toBe(true);
    held = undefined;
    await new Promise(r => setTimeout(r, 400));
    expect(lib.download()?.state).toBe('stopped');
    expect(s.seen).toHaveLength(1);
  });

  it('is listed in Pause everything while it runs, and the pause\'s cancel stops it', async () => {
    const s = await standin({ '/tiny.gguf': { slowMs: 40 } }), { lib, folder } = setup();
    expect(lib.pauseSource().work()).toEqual([]);
    await lib.startDownload({ url: s.url('/tiny.gguf'), folder });
    const [w] = lib.pauseSource().work();
    expect(w).toMatchObject({ kind: 'job', title: 'Model download: tiny.gguf', phase: 'running', cooperative: true, force: { ok: false } });
    expect(lib.pauseSource().cancel?.(w!.id, 'test')).toMatch(/part downloaded so far is kept/);
    await lib.settled();
    expect(lib.download()?.state).toBe('stopped');
    expect(lib.pauseSource().outcome?.(w!.id)).toMatch(/stopped/);
  });

  it('reads the checksum a server offers only from headers that carry a whole file\'s SHA-256', () => {
    const b64 = Buffer.from(SHA, 'hex').toString('base64');
    expect(offeredSha256(new Headers({ 'x-linked-etag': `"${SHA}"` }), false)).toMatchObject({ sha: SHA });
    expect(offeredSha256(new Headers({ 'repr-digest': `sha-256=:${b64}:` }), false)).toMatchObject({ sha: SHA });
    expect(offeredSha256(new Headers({ digest: `SHA-256=${b64}` }), true)).toMatchObject({ sha: SHA });
    expect(offeredSha256(new Headers({ digest: `SHA-256=${b64}` }), false)).toBeUndefined();
    expect(offeredSha256(new Headers({ etag: `"${SHA}"` }), true)).toBeUndefined();
    expect(urlProblem('ftp://example.invalid/a.gguf')).toMatch(/https/);
    expect(urlProblem('https://example.invalid/a.gguf')).toBeUndefined();
    expect(fileNameProblem('CON.gguf')).toBeTruthy();
    expect(fileNameProblem('model-Q4_K_M.gguf')).toBeUndefined();
  });
});

// ------------------------------------------------------------------------------------------------ the routes

describe('The model manager\'s routes', () => {
  it('only the owner\'s page (page key, approval token, Origin) changes the folders, starts, cancels or discards; nothing while paused', async () => {
    const s = await standin({ '/tiny.gguf': { slowMs: 40 } });
    const h = testApp(), folder = tmp();
    h.ctx.localModels = library(h.config.dataDir, { pause: h.ctx.pause });
    const owner = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
    const partial = [{ ...owner, ...NO_PAGE_KEY }, { origin: 'http://127.0.0.1:4871' }, { 'x-agentic-os-approval': h.ctx.orchestration.approvalToken }];
    const first = await call(h.app, 'GET', '/api/local/models');
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({ folders: [], models: [], download: null, notes: ['No folder is in the library yet.'] });
    for (const headers of partial) expect((await call(h.app, 'POST', '/api/local/models/folders', { add: folder }, headers)).status).toBe(403);
    expect(h.ctx.localModels.list()).toEqual([]);
    expect((await call(h.app, 'POST', '/api/local/models/folders', { add: folder }, owner)).json).toEqual({ folders: [folder] });
    const input = { url: s.url('/tiny.gguf'), folder };
    for (const headers of partial) {
      expect((await call(h.app, 'POST', '/api/local/models/download', input, headers)).status).toBe(403);
      expect((await call(h.app, 'POST', '/api/local/models/download/cancel', {}, headers)).status).toBe(403);
      expect((await call(h.app, 'POST', '/api/local/models/partials/discard', { folder, fileName: 'tiny.gguf' }, headers)).status).toBe(403);
    }
    expect(s.seen).toHaveLength(0);
    await h.ctx.pause.setLevel('hold', 'test');
    expect((await call(h.app, 'POST', '/api/local/models/download', input, owner)).json).toMatchObject({ code: 'PAUSED' });
    expect(s.seen).toHaveLength(0);
    await h.ctx.pause.setLevel('off', 'test');
    expect((await call(h.app, 'POST', '/api/local/models/download', input, owner)).json).toMatchObject({ state: 'downloading', fileName: 'tiny.gguf' });
    expect((await call(h.app, 'GET', '/api/local/models/download')).json.download).toMatchObject({ fileName: 'tiny.gguf' });
    expect((await call(h.app, 'GET', '/api/pause')).json.work).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'job', title: 'Model download: tiny.gguf' })]));
    expect((await call(h.app, 'POST', '/api/local/models/download/cancel', {}, owner)).json).toMatchObject({ state: 'cancelled' });
    expect((await call(h.app, 'POST', '/api/local/models/partials/discard', { folder, fileName: 'tiny.gguf' }, owner)).json).toEqual({ discarded: 'tiny.gguf' });
    expect((await call(h.app, 'POST', '/api/local/models/folders', { remove: folder }, owner)).json).toEqual({ folders: [] });
  }, 30_000);
});
