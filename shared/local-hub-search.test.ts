import { describe, expect, it } from 'vitest';
import type { GpuFact, HardwareProfile } from './local-hardware.js';
import type { GgufFacts } from './local-models.js';
import type { HubListing } from './local-hub.js';
import { GATED_WORDS, HUB_SEARCH_LIMIT, HUB_TASKS, LANGUAGE_TASKS, taskFrom, headerFileOf, hubPickOf, hubRefProblem, markHere, openView, searchAddress, stemOf, termProblem, type HubHeader } from './local-hub-search.js';

/**
 * Find a model on Hugging Face (2026-11-22): what a search asks, and what an opened result says on a 32 GiB, a 16 GiB and an
 * 8 GiB card, from a recorded file list and the layer facts of its smallest file. Pure: nothing is asked of the network.
 */

const GIB = 1024 ** 3;
const SHA = 'a'.repeat(40), H = 'b'.repeat(64);
const gpu = (name: string, vendor: GpuFact['vendor'], totalGiB: number, freeGiB: number): GpuFact => ({ id: `${vendor}-1`, name, vendor, vendorId: null, deviceId: '0001', driver: null, integrated: { value: false, source: 'vulkaninfo' },
  dedicatedTotalBytes: { value: totalGiB * GIB, source: 'dxgi-registry' }, dedicatedUsedBytes: { value: (totalGiB - freeGiB) * GIB, source: 'gpu-counters' }, dedicatedFreeBytes: { value: freeGiB * GIB, source: 'gpu-counters' } });
const pc = (g: GpuFact): HardwareProfile => ({ at: '2026-11-22T10:00:00.000Z', tookMs: 1, platform: 'win32', gpus: [g], left: [], memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 30 * GIB, source: 'node-os' } }, routes: [], sources: [], notes: [] });
const R9700 = pc(gpu('AMD Radeon AI PRO R9700', 'amd', 32, 31.5));
const RTX4080 = pc(gpu('NVIDIA GeForce RTX 4080 SUPER', 'nvidia', 16, 14));
const RX7600 = pc(gpu('AMD Radeon RX 7600', 'amd', 8, 7.6));

const file = (path: string, gib: number) => ({ path, bytes: Math.round(gib * GIB), sha256: H });
/** A repository as Hugging Face's file list gives it: five quantisations, a split BF16, a projector and a README. */
const LISTING: HubListing = {
  repo: 'someone/Model-9B-GGUF', revision: 'main', sha: SHA, gated: false, licence: 'apache-2.0', truncated: false, skipped: 0, stated: { contextTokens: 131072, parameters: 9_000_000_000, architecture: 'llama' },
  files: [
    { path: 'README.md', bytes: 4000, sha256: null }, file('Model-9B-Q3_K_M.gguf', 4.5), file('Model-9B-Q4_K_M.gguf', 5.3), file('Model-9B-Q5_K_M.gguf', 6.1), file('Model-9B-Q6_K.gguf', 7.0), file('Model-9B-Q8_0.gguf', 9.5),
    file('BF16/Model-9B-BF16-00001-of-00002.gguf', 8.4), file('BF16/Model-9B-BF16-00002-of-00002.gguf', 8.3), file('mmproj-Model-9B-F16.gguf', 0.8),
  ],
};
/** The layer facts read from the first megabyte of its smallest file: 32 layers, 4 KV heads of 128 + 128, 131,072 tokens
 * (so the context needs 64 KiB a token at f16: 2 GiB at 32,768, 4 GiB at 65,536, 8 GiB at 131,072). */
const FACTS: GgufFacts = { version: 3, architecture: 'llama', name: 'Model 9B', sizeLabel: '9B', parameters: null, quantization: 'Q3_K_M', quantSource: 'header', contextLength: 131072, layers: 32, kvHeads: 4, keyLength: 128, valueLength: 128, tensorCount: 291, headerBytes: 900, splitCount: null, kind: 'model', notes: [] };
const HEADER: HubHeader = { file: 'Model-9B-Q3_K_M.gguf', facts: FACTS, readBytes: 1024 * 1024 };
const TARGET = { folder: 'C:\\Users\\you\\Lattice Aspect\\models', inLibrary: false, drive: 'C:', freeBytes: 400 * GIB };

describe('the search', () => {
  it('asks GGUF repositories only, at most 30, by downloads or by last change, with the fields it shows and the term alone', () => {
    const url = searchAddress('https://huggingface.co', 'qwen 3.5', 'downloads');
    expect(url).toBe(`https://huggingface.co/api/models?search=qwen%203.5&filter=gguf&sort=downloads&direction=-1&limit=${HUB_SEARCH_LIMIT}&expand[]=author&expand[]=downloads&expand[]=likes&expand[]=lastModified&expand[]=gated&expand[]=tags&expand[]=pipeline_tag&expand[]=gguf`);
    expect(HUB_SEARCH_LIMIT).toBe(30);
    // the starting list has no term; recently updated sorts by Hugging Face's lastModified
    expect(searchAddress('https://huggingface.co', '', 'updated')).toMatch(/^https:\/\/huggingface\.co\/api\/models\?filter=gguf&sort=lastModified&direction=-1&limit=30&/);
    // the task filter (2026-11-24): Hugging Face's own pipeline_tag, one of the two kinds offered, and nothing else is added
    const vision = new URL(searchAddress('https://huggingface.co', 'qwen', 'downloads', 'vision'));
    expect([...new Set([...vision.searchParams.keys()])]).toEqual(['search', 'filter', 'pipeline_tag', 'sort', 'direction', 'limit', 'expand[]']);
    expect(vision.searchParams.get('pipeline_tag')).toBe('image-text-to-text');
    expect(vision.searchParams.get('filter')).toBe('gguf');
    expect(new URL(searchAddress('https://huggingface.co', '', 'downloads', 'chat')).searchParams.get('pipeline_tag')).toBe('text-generation');
    expect(searchAddress('https://huggingface.co', 'qwen', 'downloads', 'all')).toBe(url.replace('qwen%203.5', 'qwen'));
    // every kind offered is one the search keeps (a language model), and anything else asked is "any"
    for (const t of Object.values(HUB_TASKS)) expect(LANGUAGE_TASKS.has(t)).toBe(true);
    expect(taskFrom('vision')).toBe('vision');
    expect(taskFrom('text-to-image')).toBe('all');
    expect(taskFrom({ toString: () => 'chat' })).toBe('all');
    // a term is only what a model's name is written in, at most 80 characters
    expect(termProblem('')).toBeUndefined();
    expect(termProblem('Qwen3.5-9B / unsloth')).toBeUndefined();
    expect(termProblem('a&b=c')).toMatch(/letters, digits/);
    expect(termProblem('x'.repeat(81))).toBe('A search is at most 80 characters.');
    expect(termProblem(7)).toBe('Send the search as words.');
  });
});

describe('an opened result', () => {
  it('reads the layer facts from the smallest choice of the model it has most of; a choice is that model by its name without the quantisation', () => {
    expect(headerFileOf(LISTING)).toBe('Model-9B-Q3_K_M.gguf');
    expect(stemOf('Model-9B-UD-Q4_K_XL.gguf')).toBe('model-9b');
    expect(stemOf('BF16/Model-9B-BF16-00001-of-00002.gguf')).toBe('model-9b');
    expect(headerFileOf({ ...LISTING, gated: 'manual' })).toBeUndefined();
    // an importance matrix and an MTP head kept apart are not models on their own: never choices, said in a note, and a label
    // that carried its file's name only to tell it from the head gets its plain label back
    const extras = { ...LISTING, files: [...LISTING.files, file('imatrix_someone.gguf', 0.01), file('MTP/mtp-Model-9B-Q4_K_M.gguf', 1.2), file('Model-9B-UD-Q4_K_M.gguf', 5.4)] };
    const o = openView({ listing: extras, header: HEADER, hardware: R9700 });
    expect(o.choices.map((c) => c.label)).toEqual(['Q3_K_M', 'Q4_K_M', 'UD-Q4_K_M', 'Q5_K_M', 'Q6_K', 'Q8_0', 'BF16']);
    expect(o.notes).toContain('2 GGUF files are not a model on their own (an importance matrix, or an MTP head kept apart) and are not offered here.');
  });

  it('a 32 GiB card: every choice fits a long window, and the largest that keeps one is the pick, the split BF16 at 131,072', () => {
    const o = openView({ listing: LISTING, header: HEADER, hardware: R9700, target: TARGET });
    expect(o).toMatchObject({ repo: 'someone/Model-9B-GGUF', author: 'someone', name: 'Model-9B', sha: SHA, licence: 'apache-2.0', page: 'https://huggingface.co/someone/Model-9B-GGUF', max: { tokens: 131072, from: 'header' }, projectors: 1, header: { file: 'Model-9B-Q3_K_M.gguf', read: true } });
    expect(o.choices.map((c) => `${c.label}:${c.window}`)).toEqual(['Q3_K_M:131072', 'Q4_K_M:131072', 'Q5_K_M:131072', 'Q6_K:131072', 'Q8_0:131072', 'BF16:131072']);
    const bf16 = o.choices.find((c) => c.label === 'BF16')!;
    expect(o.pick).toEqual({ id: bf16.id, why: 'Lattice Aspect would pick BF16: it is the largest choice that still keeps a long window on your AMD Radeon AI PRO R9700, 131,072 tokens with every layer on the card (estimate). A larger file of the same model usually answers a little better.' });
    expect(bf16.says).toBe('Fits your AMD Radeon AI PRO R9700 with 131,072 tokens of conversation in mind (estimate)');
    expect(bf16.basedOn).toBe('An estimate: its size for the weights, and for the context\'s memory the layer facts read from the first megabyte of Model-9B-Q3_K_M.gguf on Hugging Face.');
    expect(bf16.measured).toBeUndefined();
    // a vision projector and the README are never choices
    expect(o.choices.flatMap((c) => c.files.map((f) => f.path)).some((p) => /mmproj|README/.test(p))).toBe(false);
  });

  it('a 16 GiB card: the pick keeps a long window (Q6_K at 65,536), never the larger Q8_0 that fits only a short one', () => {
    const o = openView({ listing: LISTING, header: HEADER, hardware: RTX4080, target: TARGET });
    const by = (l: string) => o.choices.find((c) => c.label === l)!;
    expect(by('Q6_K')).toMatchObject({ window: 65536, short: false, says: 'Fits your NVIDIA GeForce RTX 4080 SUPER with 65,536 tokens of conversation in mind (estimate)' });
    expect(by('Q8_0')).toMatchObject({ window: 32768, short: true, says: 'Only a short window fits your NVIDIA GeForce RTX 4080 SUPER: 32,768 tokens (estimate), fine for a chat, too small for long work' });
    expect(by('BF16')).toMatchObject({ window: null, weightsFit: false, says: 'Too large for your NVIDIA GeForce RTX 4080 SUPER with every layer on it' });
    expect(o.pick).toEqual({ id: by('Q6_K').id, why: 'Lattice Aspect would pick Q6_K: it is the largest choice that still keeps a long window on your NVIDIA GeForce RTX 4080 SUPER, 65,536 tokens with every layer on the card (estimate). The 2 larger choices fit only a shorter window or none. A larger file of the same model usually answers a little better.' });
  });

  it('an 8 GiB card: only a short window fits any choice, and the pick says so plainly', () => {
    const o = openView({ listing: LISTING, header: HEADER, hardware: RX7600, target: TARGET });
    expect(o.pick).toEqual({ id: o.choices[0]!.id, why: 'No choice keeps a long window on your AMD Radeon RX 7600. Lattice Aspect would pick Q3_K_M, the largest that fits a short one: 32,768 tokens (estimate), fine for a chat but too small for long work.' });
    expect(o.choices[1]).toMatchObject({ label: 'Q4_K_M', window: null, weightsFit: true, says: 'Does not fit your AMD Radeon RX 7600 with 32,768 tokens or more and every layer on the card (a shorter window may still fit)' });
  });

  it('gated: shown, nothing offered, no pick; the layer facts not read: no pick, and why, with each row saying whether its weights fit', () => {
    const gated = openView({ listing: { ...LISTING, gated: 'manual' }, header: null, hardware: R9700, target: TARGET });
    expect(gated).toMatchObject({ gated: 'manual', pick: null, noPick: GATED_WORDS });
    expect(gated.choices.every((c) => !c.offered && c.why === GATED_WORDS && c.says === `Not offered: ${GATED_WORDS}`)).toBe(true);
    const unread = openView({ listing: LISTING, header: { file: 'Model-9B-Q3_K_M.gguf', facts: null, problem: 'Hugging Face answered 503 for the file', readBytes: 0 }, hardware: RTX4080, target: TARGET });
    expect(unread.pick).toBeNull();
    expect(unread.noPick).toBe('No choice is marked: the layer facts could not be read from Hugging Face (Hugging Face answered 503 for the file), so how long a window fits is not known. Each row says whether its weights fit.');
    expect(unread.choices[0]!.says).toBe('The weights fit your NVIDIA GeForce RTX 4080 SUPER; how long a window fits is not known (no layer facts)');
    expect(unread.max).toEqual({ tokens: 131072, from: 'repository' });
    // no hardware reading: nothing is judged
    expect(openView({ listing: LISTING, header: HEADER, hardware: null }).noPick).toBe('This PC\'s graphics card has not been read yet, so no choice is marked.');
  });
});

describe('handing a choice on', () => {
  it('a choice\'s model files only, with the sizes and SHA-256 of the list at the pinned commit; refused when gated or unknown', () => {
    const o = openView({ listing: LISTING, header: HEADER, hardware: R9700 });
    const bf16 = o.choices.find((c) => c.label === 'BF16')!;
    const p = hubPickOf(LISTING, HEADER, bf16.id);
    expect(p).toEqual({
      repo: 'someone/Model-9B-GGUF', revision: SHA, choice: bf16.id, label: 'BF16', name: 'Model-9B', fullName: 'Model-9B (BF16)', facts: FACTS, contextMax: 131072, licence: 'apache-2.0',
      files: [file('BF16/Model-9B-BF16-00001-of-00002.gguf', 8.4), file('BF16/Model-9B-BF16-00002-of-00002.gguf', 8.3)],
    });
    expect(hubPickOf({ ...LISTING, gated: 'auto' }, HEADER, bf16.id)).toEqual({ problem: GATED_WORDS });
    expect(hubPickOf(LISTING, HEADER, '/nope')).toEqual({ problem: 'That choice is not in the repository\'s file list as it was read. Open the result again.' });
    expect(hubRefProblem({ repo: 'someone/Model-9B-GGUF', revision: SHA, choice: bf16.id })).toBeUndefined();
    expect(hubRefProblem({ repo: 'someone/Model-9B-GGUF', revision: 'main', choice: bf16.id })).toMatch(/40 hexadecimal digits/);
    expect(hubRefProblem({ repo: '../x', revision: SHA, choice: 'a' })).toBe('Give the repository as owner/name.');
  });

  it('a choice whose files are already in the library is marked as here (2026-11-23), whole for a split file, never by name alone', () => {
    const o = openView({ listing: LISTING, header: HEADER, hardware: R9700, target: TARGET });
    const lib = (models: Array<{ fileName: string; bytes: number }>) => ({ at: '', tookMs: 1, folders: [], download: null, notes: [], set: null, models: models.map((m) => ({ id: m.fileName, folder: 'D:\\M', path: `D:\\M\\${m.fileName}`, relative: m.fileName, fileName: m.fileName, format: 'gguf' as const, role: 'model' as const, bytes: m.bytes, parts: { found: 1, expected: null }, modifiedAt: '', header: null, usedBy: [] })) });
    const marked = markHere(o, lib([{ fileName: 'Model-9B-Q4_K_M.gguf', bytes: Math.round(5.3 * GIB) }, { fileName: 'Model-9B-Q6_K.gguf', bytes: 1 }, { fileName: 'Model-9B-BF16-00001-of-00002.gguf', bytes: Math.round(8.4 * GIB) + Math.round(8.3 * GIB) }]));
    expect(marked.choices.filter((c) => c.here).map((c) => [c.label, c.here])).toEqual([['Q4_K_M', 'D:\\M\\Model-9B-Q4_K_M.gguf'], ['BF16', 'D:\\M\\Model-9B-BF16-00001-of-00002.gguf']]);
    // a file of a choice's name that is another file (2026-11-23): said, since a download into its folder would be refused
    expect(marked.choices.filter((c) => c.sameName).map((c) => [c.label, c.sameName])).toEqual([['Q6_K', 'D:\\M\\Model-9B-Q6_K.gguf is a different file of that name (1 bytes). Lattice Aspect never overwrites a file, so this choice downloads into that folder only once that file is moved away.']]);
    expect(markHere(o, null)).toBe(o);
  });
});
