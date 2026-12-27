import fs from 'node:fs';
import { GGUF_FILE_TYPES, type GgufFacts, type HeaderRead, type HeaderState } from '../../shared/local-models.js';
import { quantFromName, type SlidingWindowSpec } from '../../shared/local-hardware.js';

/**
 * Reading a GGUF file's header (upgrade plan 4.3, 2026-11-10) without loading the model: the metadata and the tensor list
 * sit before the weights, so a reader stops there. Only GGUF versions 2 and 3 (little-endian, every count 64 bits) are
 * read; version 1 (2023) and big-endian files are said to be unsupported.
 *
 * Bounded: at most `cap` bytes are ever read (64 MiB by default; a large vocabulary makes a header a few megabytes), no
 * text or array larger than what is left of the cap is allocated, and implausible counts are refused before any loop.
 * Values are kept only for the keys the model manager shows; the tokenizer's lists are skipped over, never stored.
 */

export const DEFAULT_HEADER_CAP = 64 * 1024 * 1024;
const FIRST_READ = 1024 * 1024;
const MAX_COUNT = 1_000_000;
const MAX_DIMS = 8;
const MAX_KEY = 65_535;
const MAX_KEPT_ARRAY = 65_536;
const MAX_KEPT_TEXT = 1024;

export type GgufParse = { kind: 'ok'; facts: GgufFacts } | { kind: 'need-more'; atLeast: number } | { kind: 'bad'; state: Exclude<HeaderState, 'read' | 'unreadable'>; reason: string };

class Short { constructor(readonly atLeast: number) {} }
class Bad { constructor(readonly state: Exclude<HeaderState, 'read' | 'unreadable'>, readonly reason: string) {} }

const mib = (n: number) => `${(n / 1024 / 1024).toFixed(n >= 10 * 1024 * 1024 ? 0 : 1)} MiB`;
/** Value types (gguf_type in ggml's gguf.h) and the bytes of one element; 8 (text) and 9 (array) are read by length. */
const SIZE: Record<number, number> = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };
/** The least one element of each type takes, for the check before an array is walked. */
const LEAST = (t: number) => SIZE[t] ?? 8;
/** The keys whose values are kept: the general ones by name, the architecture's by their ending. */
const GENERAL = new Set(['general.architecture', 'general.name', 'general.size_label', 'general.file_type', 'general.type', 'split.count', 'split.no']);
const ARCH_ENDINGS = [
  '.context_length', '.block_count', '.attention.head_count_kv', '.attention.head_count',
  '.attention.key_length', '.attention.value_length', '.embedding_length', '.nextn_predict_layers',
  '.full_attention_interval', '.attention.sliding_window', '.attention.sliding_window_pattern',
  '.attention.key_length_swa', '.attention.value_length_swa', '.attention.shared_kv_layers',
];
const wanted = (key: string) => GENERAL.has(key) || ARCH_ENDINGS.some(e => key.endsWith(e));

type Value = number | string | boolean | number[] | boolean[] | null;

/**
 * Parse a GGUF header from the start of a file. `fileSize`, when given, tells a file cut short (truncated) from a buffer
 * that simply needs more of the file (need-more, with how much). `cap` is the most the header may take.
 *
 * partial (2026-11-22, Hugging Face search): the buffer is only the first bytes of a file on Hugging Face, read before
 * anything is downloaded. When it ends (or reaches the cap) after the architecture and its layer facts were read, the
 * facts read so far are the answer: the name, the window and the layer facts, which come before the tokenizer's lists in
 * every header seen; the tensor list is not read, so the parameter count is null.
 */
export function parseGgufHeader(buf: Uint8Array, opts: { fileSize?: number; cap?: number; fileName?: string; partial?: boolean } = {}): GgufParse {
  const cap = opts.cap ?? DEFAULT_HEADER_CAP, size = opts.fileSize;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const text = new TextDecoder('utf-8', { fatal: false });
  let pos = 0;
  const need = (n: number) => {
    const end = pos + n;
    if (end > cap) throw new Bad('oversized', `The header runs past ${mib(cap)}, the most read, so its facts were not read.`);
    if (size !== undefined && end > size) throw new Bad('truncated', `The file ends inside its header (it is ${size.toLocaleString('en-US')} bytes): it is cut short, or still being written.`);
    if (end > buf.length) throw new Short(end);
  };
  const u32 = () => { need(4); const v = view.getUint32(pos, true); pos += 4; return v; };
  const u64 = () => { need(8); const v = view.getBigUint64(pos, true); pos += 8; return v; };
  const count = (what: string) => { const v = u64(); if (v > BigInt(MAX_COUNT)) throw new Bad('unsupported', `It claims ${v.toString()} ${what}, which no real header has.`); return Number(v); };
  const str = (keep: boolean, max = MAX_KEPT_TEXT): string | null => {
    const len = u64();
    if (len > BigInt(cap)) throw new Bad('oversized', `It holds a text value of ${len.toString()} bytes, more than the ${mib(cap)} read.`);
    const n = Number(len);
    need(n);
    const out = keep ? text.decode(buf.subarray(pos, pos + Math.min(n, max))) : null;
    pos += n;
    return out;
  };
  const scalar = (t: number): number | boolean => {
    const n = SIZE[t]!; need(n);
    let v: number | boolean;
    switch (t) {
      case 0: v = view.getUint8(pos); break;
      case 1: v = view.getInt8(pos); break;
      case 2: v = view.getUint16(pos, true); break;
      case 3: v = view.getInt16(pos, true); break;
      case 4: v = view.getUint32(pos, true); break;
      case 5: v = view.getInt32(pos, true); break;
      case 6: v = view.getFloat32(pos, true); break;
      case 7: v = view.getUint8(pos) !== 0; break;
      case 10: v = Number(view.getBigUint64(pos, true)); break;
      case 11: v = Number(view.getBigInt64(pos, true)); break;
      default: v = view.getFloat64(pos, true);
    }
    pos += n;
    return v;
  };
  const value = (t: number, keep: boolean, depth = 0): Value => {
    if (t === 8) return str(keep);
    if (t === 9) {
      if (depth > 2) throw new Bad('unsupported', 'It nests lists more deeply than a model header does.');
      const et = u32(), n = count('list items');
      if (et !== 8 && et !== 9 && SIZE[et] === undefined) throw new Bad('unsupported', `It holds a list of a value type (${et}) this reader does not know.`);
      if (pos + n * LEAST(et) > cap) throw new Bad('oversized', `It holds a list of ${n.toLocaleString('en-US')} items, more than the ${mib(cap)} read.`);
      if (et === 8 || et === 9) { for (let i = 0; i < n; i += 1) value(et, false, depth + 1); return null; }
      const bytes = n * SIZE[et]!;
      need(bytes);
      if (!keep || n > MAX_KEPT_ARRAY) { pos += bytes; return null; }
      if (et === 7) {
        const out: boolean[] = [];
        for (let i = 0; i < n; i += 1) out.push(scalar(et) as boolean);
        return out;
      }
      const out: number[] = [];
      for (let i = 0; i < n; i += 1) out.push(scalar(et) as number);
      return out;
    }
    if (SIZE[t] === undefined) throw new Bad('unsupported', `It holds a value type (${t}) this reader does not know.`);
    return scalar(t);
  };

  const kept = new Map<string, Value>();
  let version = 0, tensorCount = 0;
  try {
    need(4);
    if (buf[0] !== 0x47 || buf[1] !== 0x47 || buf[2] !== 0x55 || buf[3] !== 0x46) return { kind: 'bad', state: 'not-gguf', reason: 'It does not begin with the GGUF mark, so it is not a GGUF file (or it is damaged).' };
    pos = 4;
    version = u32();
    if (version === 1) return { kind: 'bad', state: 'unsupported', reason: 'It is GGUF version 1 (2023), which this reader does not take. A current llama.cpp can convert it.' };
    if (version > 3) return { kind: 'bad', state: 'unsupported', reason: (version & 0xffff) === 0 ? 'It looks like a big-endian GGUF file, which this reader does not take.' : `It is GGUF version ${version}, newer than this reader knows.` };
    if (version < 2) return { kind: 'bad', state: 'unsupported', reason: `It names GGUF version ${version}, which does not exist.` };
    tensorCount = count('tensors');
    const kvCount = count('metadata entries');
    for (let i = 0; i < kvCount; i += 1) {
      const keyLen = (() => { const save = pos; const l = u64(); pos = save; return l; })();
      if (keyLen > BigInt(MAX_KEY)) throw new Bad('unsupported', `A metadata key is ${keyLen.toString()} bytes long; a GGUF key is at most ${MAX_KEY}.`);
      const key = str(true, MAX_KEY)!;
      const t = u32();
      const keep = wanted(key);
      const v = value(t, keep);
      if (keep) kept.set(key, v);
    }
    let parameters = 0;
    for (let i = 0; i < tensorCount; i += 1) {
      str(false);
      const dims = u32();
      if (dims > MAX_DIMS) throw new Bad('unsupported', `A tensor has ${dims} dimensions; a GGUF tensor has at most ${MAX_DIMS}.`);
      let elements = 1;
      for (let d = 0; d < dims; d += 1) {
        const n = u64();
        if (n > 2n ** 48n) throw new Bad('unsupported', 'A tensor claims a dimension no real model has.');
        elements *= Number(n);
      }
      u32(); u64();
      parameters += elements;
    }
    return { kind: 'ok', facts: factsFrom(version, tensorCount, parameters, pos, kept, opts.fileName) };
  } catch (error) {
    // partial: the first bytes ran out (or reached the cap) after the layer facts; what was read is the answer
    const ranOut = error instanceof Short || (error instanceof Bad && error.state === 'oversized');
    if (opts.partial && ranOut && version) {
      const facts = factsFrom(version, tensorCount, 0, pos, kept, opts.fileName);
      if (facts.architecture && facts.layers) return { kind: 'ok', facts: { ...facts, parameters: null, notes: [...facts.notes, `Read from the first ${mib(Math.min(buf.length, cap))} of the file: its name, window and layer facts; its tensor list was not read.`] } };
    }
    if (error instanceof Short) return { kind: 'need-more', atLeast: error.atLeast };
    if (error instanceof Bad) return { kind: 'bad', state: error.state, reason: error.reason };
    throw error;
  }
}

const num = (v: Value | undefined): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
const txt = (v: Value | undefined): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

function factsFrom(version: number, tensorCount: number, parameters: number, headerBytes: number, kv: Map<string, Value>, fileName?: string): GgufFacts {
  const notes: string[] = [];
  const architecture = txt(kv.get('general.architecture'));
  const a = (k: string) => (architecture ? kv.get(`${architecture}.${k}`) : undefined);
  const fileType = kv.get('general.file_type');
  let quantization: string | null = typeof fileType === 'number' ? GGUF_FILE_TYPES[fileType] ?? null : null, quantSource: GgufFacts['quantSource'] = quantization ? 'header' : null;
  if (typeof fileType === 'number' && !quantization) notes.push(`Its file type (${fileType}) is not one this build names.`);
  if (!quantization && fileName) { const q = quantFromName(fileName); if (q) { quantization = q; quantSource = 'file name'; } }
  const layers = num(a('block_count'));
  const numArr = (v: Value | undefined): number[] | null => (Array.isArray(v) && (v.length === 0 || typeof v[0] === 'number') ? (v as number[]) : null);
  const heads = a('attention.head_count'), kvRaw = a('attention.head_count_kv');
  const headsArr = numArr(heads), kvNums = numArr(kvRaw);
  const headCount = headsArr ? Math.max(0, ...headsArr) || null : num(heads);
  let kvHeads: number | null;
  if (kvNums) {
    // one figure per layer (some layers may have no attention at all): the sum over layers is what the cache holds
    const sum = kvNums.reduce((s, x) => s + (Number.isFinite(x) && x > 0 ? x : 0), 0);
    kvHeads = layers && sum > 0 ? sum / layers : null;
    if (kvHeads !== null) notes.push('Its KV heads differ by layer; the estimate uses their sum over the layers.');
  } else kvHeads = num(kvRaw) ?? (kvRaw === undefined ? headCount : null);
  // a hybrid model (2026-11-22; qwen35 and qwen3next write full_attention_interval): only every Nth layer has attention, and
  // llama.cpp keeps a KV cache for those alone (its recurrent layers hold a small fixed state instead), so the KV heads are
  // spread over the layers that have them, as the per-layer list above is
  const interval = num(a('full_attention_interval'));
  let hybrid = false;
  if (!Array.isArray(kvRaw) && kvHeads !== null && layers && interval && interval > 1 && Number.isInteger(interval)) {
    const attention = Math.floor(layers / interval);
    if (attention > 0) {
      kvHeads = (kvHeads * attention) / layers;
      hybrid = true;
      notes.push(`Only every ${interval}th layer has attention: ${attention} of its ${layers} layers keep a KV cache, so the estimate counts those (the others' small fixed state is not counted).`);
    }
  }
  if (!hybrid && architecture && /^(qwen35|qwen35moe|qwen3next|mamba|mamba2|rwkv|rwkv6|rwkv7|jamba|bamba|zamba|zamba2|plamo2|granitehybrid|nemotron_h|falcon_h1)$/i.test(architecture)) {
    hybrid = true;
  }
  const embedding = num(a('embedding_length'));
  const perHead = embedding && headCount ? embedding / headCount : null;
  const keyLength = num(a('attention.key_length')) ?? perHead, valueLength = num(a('attention.value_length')) ?? perHead;

  // Sliding-window attention (SWA) layout from the GGUF header (2026-11-24; C3: applied ONLY where supported by evidence):
  // - explicit <arch>.attention.sliding_window_pattern (boolean array or integer period >= 2),
  // - gemma4 (measured across all 6 C2-gemma4-26b-a4b-* runs to 0.00 GiB),
  // - gpt-oss / gptoss (alternating 1:1 SWA; verified against real gpt-oss-20b-Q4_K_M.gguf header and shipped R9700 runs:
  //   24L × 8 KV × 64+64, sliding_window=128 -> +2.25 GiB KV from 32K to 131K vs measured +2.6 GiB in catalog-shipped.ts).
  // Held as full-attention until each is measured: gemma2, gemma3/3n (without explicit pattern), cohere2, olmo2/olmoe,
  // mistral/mistral3, phi3, qwen2/qwen2moe (docs/research/model-intelligence-estimator-calibration-results-2026-11.md).
  let sliding: SlidingWindowSpec | undefined;
  const slidingWindow = num(a('attention.sliding_window'));
  if (slidingWindow && layers && keyLength && valueLength && kvHeads !== null) {
    const sharedKv = num(a('attention.shared_kv_layers')) ?? 0;
    const activeLayers = sharedKv > 0 && sharedKv < layers ? layers - sharedKv : layers;
    const patRaw = a('attention.sliding_window_pattern');
    const archLower = (architecture ?? '').toLowerCase();
    let isSwa: boolean[] | null = null;
    if (Array.isArray(patRaw) && patRaw.length >= activeLayers && typeof patRaw[0] === 'boolean') {
      // Explicit per-layer boolean pattern (e.g. Gemma 4: [true, true, true, true, true, false, ...])
      isSwa = (patRaw as boolean[]).slice(0, activeLayers);
    } else if (typeof patRaw === 'number' && Number.isInteger(patRaw) && patRaw >= 2) {
      // Explicit integer period P: every P-th layer (1-indexed) is full attention, others are SWA
      isSwa = Array.from({ length: activeLayers }, (_, i) => ((i + 1) % patRaw) !== 0);
    } else if (archLower === 'gemma4') {
      // Measured Gemma 4 pattern fallback if a Gemma 4 header omits sliding_window_pattern (5 SWA + 1 full)
      isSwa = Array.from({ length: activeLayers }, (_, i) => ((i + 1) % 6) !== 0);
    } else if (archLower === 'gpt-oss' || archLower === 'gptoss') {
      // Alternating 1:1 SWA (even layers SWA, odd layers full), matching real gpt-oss-20b GGUF ("gpt-oss") and R9700 runs
      isSwa = Array.from({ length: activeLayers }, (_, i) => (i % 2) === 0);
    }
    if (isSwa) {
      const kvArr = Array.isArray(kvRaw) && typeof kvRaw[0] === 'number' ? (kvRaw as number[]) : null;
      const kvScalar = !kvArr ? (num(kvRaw) ?? (kvRaw === undefined ? headCount : null)) : null;
      const swaKeyLength = num(a('attention.key_length_swa')) ?? keyLength;
      const swaValueLength = num(a('attention.value_length_swa')) ?? valueLength;
      let fullLayers = 0, fullHeadSum = 0, slidingLayers = 0, slidingHeadSum = 0;
      for (let i = 0; i < activeLayers; i += 1) {
        const h = kvArr ? (Number.isFinite(kvArr[i]) && kvArr[i]! > 0 ? kvArr[i]! : 0) : (kvScalar ?? 0);
        if (h <= 0) continue;
        if (isSwa[i]) { slidingLayers += 1; slidingHeadSum += h; }
        else { fullLayers += 1; fullHeadSum += h; }
      }
      if (slidingLayers > 0) {
        sliding = {
          window: slidingWindow,
          fullLayers,
          fullKvHeads: fullLayers > 0 ? fullHeadSum / fullLayers : 0,
          fullKeyLength: keyLength,
          fullValueLength: valueLength,
          slidingLayers,
          slidingKvHeads: slidingHeadSum / slidingLayers,
          slidingKeyLength: swaKeyLength,
          slidingValueLength: swaValueLength,
        };
        notes.push(
          fullLayers > 0
            ? `Uses sliding-window attention (window ${slidingWindow.toLocaleString('en-US')}): ${slidingLayers} sliding layers and ${fullLayers} full-attention layers.`
            : `Uses sliding-window attention (window ${slidingWindow.toLocaleString('en-US')}) across all ${slidingLayers} layers.`,
        );
      }
    }
  }

  if (!architecture) notes.push('It does not name its architecture.');
  if (tensorCount === 0) notes.push('It holds no tensors (a vocabulary-only file?).');
  return {
    version, architecture, name: txt(kv.get('general.name')), sizeLabel: txt(kv.get('general.size_label')), parameters: tensorCount ? parameters : null, quantization, quantSource,
    contextLength: num(a('context_length')), layers, kvHeads, keyLength, valueLength, tensorCount, headerBytes, splitCount: num(kv.get('split.count')), kind: txt(kv.get('general.type')),
    // cockpit plan C7: an MTP head, as llama.cpp names it in a header (kept only when the header says so)
    ...(num(a('nextn_predict_layers')) ? { mtpLayers: num(a('nextn_predict_layers')) } : {}),
    ...(hybrid ? { hybrid: true } : {}),
    ...(sliding ? { sliding } : {}),
    notes,
  };
}

/** Read a file's header: the first megabyte, then more only as the parse asks, never past the cap or the file's end. */
export async function readGgufHeader(file: string, opts: { cap?: number } = {}): Promise<HeaderRead> {
  const cap = opts.cap ?? DEFAULT_HEADER_CAP;
  let fh: fs.promises.FileHandle | undefined;
  let readBytes = 0;
  try {
    fh = await fs.promises.open(file, 'r');
    const size = (await fh.stat()).size;
    let want = Math.min(size, cap, FIRST_READ);
    for (let round = 0; round < 12; round += 1) {
      const buf = Buffer.alloc(want);
      let got = 0;
      while (got < want) { const r = await fh.read(buf, got, want - got, got); if (!r.bytesRead) break; got += r.bytesRead; }
      readBytes = Math.max(readBytes, got);
      const parsed = parseGgufHeader(buf.subarray(0, got), { fileSize: got < want ? got : size, cap, fileName: file.split(/[\\/]/).pop() });
      if (parsed.kind === 'ok') return { state: 'read', facts: parsed.facts, readBytes };
      if (parsed.kind === 'bad') return { state: parsed.state, reason: parsed.reason, readBytes };
      const next = Math.min(size, cap, Math.max(parsed.atLeast, want * 4));
      if (next <= want) return { state: 'truncated', reason: 'The header could not be read to its end.', readBytes };
      want = next;
    }
    return { state: 'oversized', reason: 'The header did not end within the reads allowed.', readBytes };
  } catch (error) {
    return { state: 'unreadable', reason: `It could not be read (${(error as NodeJS.ErrnoException).code ?? (error as Error).message}).`, readBytes };
  } finally { await fh?.close().catch(() => undefined); }
}
