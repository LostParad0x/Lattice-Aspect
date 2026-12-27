import { describe, it, expect } from 'vitest';
import { HUB_MAX_FILES, NO_GGUF, catalogSet, hubChoices, quantLabel, hubFileAddress, hubLook, repoFolderName, repoProblem, revisionProblem, setFilesOf, type HubFile, type HubListing } from './local-hub';
import { setPathProblem } from './local-models';
import type { CatalogModel } from './local-catalog';
import type { HardwareProfile } from './local-hardware';

/** Hugging Face as a model source (cockpit plan C3, 2026-11-22): a repository's files as choices, and catalog sets. */

const GIB = 1024 ** 3;
const sha = (n: number) => n.toString(16).padStart(64, '0');
let next = 1;
const file = (path: string, bytes: number | null = GIB, hash: string | null = sha(next++)): HubFile => ({ path, bytes, sha256: hash });

describe('hubChoices', () => {
  it('makes one choice per single file, labelled by its quantisation, smallest first, and leaves other files out', () => {
    const c = hubChoices([file('README.md', 4000, null), file('model-Q8_0.gguf', 8 * GIB), file('model-Q4_K_M.gguf', 4 * GIB), file('model-BF16.gguf', 16 * GIB), file('config.json', 100, null), file('pic.png', 9000, null)]);
    expect(c.problem).toBeUndefined();
    expect(c.choices.map((x) => [x.label, x.totalBytes, x.offered, x.parts])).toEqual([['Q4_K_M', 4 * GIB, true, null], ['Q8_0', 8 * GIB, true, null], ['BF16', 16 * GIB, true, null]]);
    expect(c.projectors).toEqual([]);
  });

  it('reads variants whole (UD-Q4_K_XL, Q2_K_L), falls back to the file name, and keeps two of the same quantisation apart', () => {
    const c = hubChoices([file('Thing-UD-Q4_K_XL.gguf', GIB / 4), file('Thing-Q2_K_L.gguf', GIB / 3), file('Thing-Q2_K.gguf', GIB / 2), file('plain-model.gguf', GIB), file('a/m-Q4_K_M.gguf', 2 * GIB), file('b/m-Q4_K_M.gguf', 3 * GIB)]);
    expect(c.choices.map((x) => x.label)).toEqual(['UD-Q4_K_XL', 'Q2_K_L', 'Q2_K', 'plain-model.gguf', 'Q4_K_M · a/m-Q4_K_M.gguf', 'Q4_K_M · b/m-Q4_K_M.gguf']);
    expect(quantLabel('LFM2.5-1.2B-Instruct-BF16')).toBe('BF16');
    expect(quantLabel('model-iq4_xs')).toBe('IQ4_XS');
    expect(quantLabel('Q5_K_M-imatrix-model')).toBe('Q5_K_M');
    expect(quantLabel('model', 'quants/Q3_K_S')).toBe('Q3_K_S');
    expect(quantLabel('model')).toBeUndefined();
  });

  it('groups a split file into one choice with every part, in order, and marks one with a part missing incomplete', () => {
    const whole = hubChoices([file('Q6_K/big-Q6_K-00002-of-00003.gguf'), file('Q6_K/big-Q6_K-00001-of-00003.gguf'), file('Q6_K/big-Q6_K-00003-of-00003.gguf')]);
    expect(whole.choices).toHaveLength(1);
    expect(whole.choices[0]).toMatchObject({ label: 'Q6_K', folder: 'Q6_K', totalBytes: 3 * GIB, parts: { found: 3, expected: 3 }, offered: true });
    expect(whole.choices[0]!.files.map((f) => f.path)).toEqual(['Q6_K/big-Q6_K-00001-of-00003.gguf', 'Q6_K/big-Q6_K-00002-of-00003.gguf', 'Q6_K/big-Q6_K-00003-of-00003.gguf']);
    const missing = hubChoices([file('big-Q6_K-00001-of-00003.gguf'), file('big-Q6_K-00003-of-00003.gguf')]);
    expect(missing.choices[0]).toMatchObject({ parts: { found: 2, expected: 3 }, offered: false, why: expect.stringMatching(/Only 2 of its 3 files are listed, so it is incomplete/) });
  });

  it('reads a quantisation from its sub-folder when the file name has none', () => {
    const c = hubChoices([file('IQ4_XS/model-00001-of-00002.gguf'), file('IQ4_XS/model-00002-of-00002.gguf')]);
    expect(c.choices[0]).toMatchObject({ label: 'IQ4_XS', folder: 'IQ4_XS', offered: true });
  });

  it('lists files whose name carries mmproj as optional projectors, never as choices', () => {
    const c = hubChoices([file('model-Q4_K_M.gguf'), file('mmproj-F16.gguf', 800_000_000), file('mmproj-BF16.gguf', 810_000_000, null)]);
    expect(c.choices.map((x) => x.label)).toEqual(['Q4_K_M']);
    expect(c.projectors.map((p) => [p.path, p.bytes, p.offered])).toEqual([['mmproj-F16.gguf', 800_000_000, true], ['mmproj-BF16.gguf', 810_000_000, false]]);
    expect(c.projectors[1]!.why).toMatch(/no SHA-256/);
    // a projector alone is not a model
    expect(hubChoices([file('mmproj-F16.gguf')]).problem).toBe(NO_GGUF);
  });

  it('answers a repository with no GGUF in plain words', () => {
    const c = hubChoices([file('model.safetensors', 5 * GIB), file('README.md', 10, null)]);
    expect(c).toMatchObject({ choices: [], projectors: [], problem: 'This repository has no GGUF files. Lattice Aspect fetches GGUF sets from Hugging Face; other formats are fetched by address.' });
  });

  it('does not offer a set with a file that has no SHA-256 or no size: a set is always verified', () => {
    const c = hubChoices([file('a-Q4_0.gguf', GIB, null), file('b-Q5_0.gguf', null)]);
    expect(c.choices.find((x) => x.label === 'Q4_0')).toMatchObject({ offered: false, why: expect.stringMatching(/a-Q4_0\.gguf has no SHA-256 in the Hub's file list, and a set is always verified/) });
    expect(c.choices.find((x) => x.label === 'Q5_0')).toMatchObject({ offered: false, totalBytes: null, why: expect.stringMatching(/no size/) });
  });

  it('reads at most 2,000 files and says so', () => {
    const many = Array.from({ length: HUB_MAX_FILES + 50 }, (_, i) => file(`part/x-${i}.bin`, 1));
    many.push(file('late-Q4_K_M.gguf'));
    const c = hubChoices(many);
    expect(c.problem).toBe(NO_GGUF);
    expect(c.notes.join(' ')).toMatch(/lists 2,051 files; only the first 2,000 were read/);
  });

  it('refuses paths a set does not take', () => {
    expect(hubChoices([file('../escape-Q4_0.gguf')]).choices[0]).toMatchObject({ offered: false });
    expect(setPathProblem('a/../b.gguf')).toBeTruthy();
    expect(setPathProblem('C:/x.gguf')).toBeTruthy();
    expect(setPathProblem('a\\b.gguf')).toBeTruthy();
    expect(setPathProblem('CON/b.gguf')).toBeTruthy();
    expect(setPathProblem('dir./b.gguf')).toBeTruthy();
    expect(setPathProblem('model.bin')).toMatch(/\.gguf/);
    expect(setPathProblem('Q4_K_M/model-Q4_K_M-00001-of-00002.gguf')).toBeUndefined();
  });
});

describe('hubLook and the small rules', () => {
  const listing = (over: Partial<HubListing> = {}): HubListing => ({ repo: 'someone/model-GGUF', revision: 'main', sha: 'c'.repeat(40), gated: false, licence: 'apache-2.0', files: [file('model-Q4_K_M.gguf', 4 * GIB), file('mmproj-F16.gguf', GIB)], truncated: false, skipped: 0, ...over });
  const hw: HardwareProfile = {
    at: '2026-11-22T08:00:00.000Z', tookMs: 1, platform: 'win32', left: [], routes: [], sources: [], notes: [],
    gpus: [{ id: 'c0', name: 'Card A', vendor: 'other', vendorId: null, deviceId: null, driver: null, integrated: { value: false, source: 'name' }, dedicatedTotalBytes: { value: 24 * GIB, source: 'dxgi-registry' }, dedicatedUsedBytes: { value: null, source: 'none' }, dedicatedFreeBytes: { value: 20 * GIB, source: 'gpu-counters' } }],
    memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 32 * GIB, source: 'node-os' } },
  };

  it('fits each choice from its size alone, in the words for weights known and context memory unknown', () => {
    const look = hubLook(listing(), hw);
    expect(look.choices[0]!.fit).toMatchObject({ verdict: 'one-card', contextUnknown: true, headline: expect.stringMatching(/^The weights fit on Card A, with .* left for the context\. Whether 8,192 tokens fit in that is unknown\.$/) });
    expect(look).toMatchObject({ fileCount: 2, hardwareAt: hw.at, licence: 'apache-2.0' });
    expect(hubLook(listing(), null).choices[0]!.fit!.verdict).toBe('unknown');
  });

  it('offers nothing from a gated repository, and says why', () => {
    const look = hubLook(listing({ gated: 'manual' }), hw);
    expect(look.choices.every((c) => !c.offered && /gated \(manual\)/.test(c.why ?? ''))).toBe(true);
    expect(look.projectors.every((p) => !p.offered)).toBe(true);
  });

  it('notes a list the service cut short, and entries left out', () => {
    expect(hubLook(listing({ truncated: true, skipped: 2 }), null).notes.join(' ')).toMatch(/more than 2,000 files.*2 entries of the list/);
  });

  it('checks repositories and revisions, names the sub-folder and builds the address', () => {
    expect(repoProblem('unsloth/LFM2.5-1.2B-Instruct-GGUF')).toBeUndefined();
    for (const bad of ['nope', 'a/b/c', '../x', 'a/..', 'a b/c', 'https://huggingface.example/a/b', '']) expect(repoProblem(bad)).toBeTruthy();
    expect(revisionProblem(undefined)).toBeUndefined();
    expect(revisionProblem('')).toBeUndefined();
    expect(revisionProblem('v1.0')).toBeUndefined();
    expect(revisionProblem('c'.repeat(40))).toBeUndefined();
    for (const bad of ['a/b', '..', 'x..y', 'main?x=1', 'a#b', 'x'.repeat(101)]) expect(revisionProblem(bad)).toBeTruthy();
    expect(repoFolderName('unsloth/LFM2.5-1.2B-Instruct-GGUF')).toBe('unsloth--LFM2.5-1.2B-Instruct-GGUF');
    expect(repoFolderName('owner/name.')).toBe('owner--name_');
    expect(hubFileAddress('https://hub.example', 'o/n', 'c'.repeat(40), 'Q4 K/a b.gguf')).toBe(`https://hub.example/o/n/resolve/${'c'.repeat(40)}/Q4%20K/a%20b.gguf`);
  });

  it('turns a choice and the projectors picked into a set\'s files', () => {
    const look = hubLook(listing(), null);
    expect(setFilesOf(look.choices[0]!, look.projectors).map((f) => [f.path, f.bytes])).toEqual([['model-Q4_K_M.gguf', 4 * GIB], ['mmproj-F16.gguf', GIB]]);
  });
});

describe('catalogSet', () => {
  const model = (files: CatalogModel['files'], over: Partial<CatalogModel> = {}): CatalogModel => ({ id: 'm', name: 'Model M', kind: 'text', source: { kind: 'huggingface', repo: 'someone/m-GGUF', revision: 'd'.repeat(40) }, files, ...over });
  const FILES: CatalogModel['files'] = [
    { path: 'm-Q4_K_M-00001-of-00002.gguf', role: 'model', bytes: 5 * GIB, sha256: sha(1) }, { path: 'm-Q4_K_M-00002-of-00002.gguf', role: 'shard', bytes: 5 * GIB, sha256: sha(2) },
    { path: 'mtp.gguf', role: 'mtp-head', bytes: GIB, sha256: sha(3) }, { path: 'mmproj.gguf', role: 'projector', bytes: GIB, sha256: sha(4) }, { path: 'draft.gguf', role: 'draft', bytes: GIB, sha256: sha(5) },
  ];

  it('takes model, shard and mtp-head by default, and the projector and draft only when asked', () => {
    expect(catalogSet(model(FILES)).files.map((f) => f.path)).toEqual(['m-Q4_K_M-00001-of-00002.gguf', 'm-Q4_K_M-00002-of-00002.gguf', 'mtp.gguf']);
    expect(catalogSet(model(FILES), ['model', 'shard', 'projector']).files.map((f) => f.path)).toEqual(['m-Q4_K_M-00001-of-00002.gguf', 'm-Q4_K_M-00002-of-00002.gguf', 'mmproj.gguf']);
    expect(catalogSet(model(FILES), ['vae']).problem).toMatch(/takes the roles/);
  });

  it('is not fetchable when a file has no SHA-256, when it is gated, or when nothing has the roles asked', () => {
    expect(catalogSet(model([{ path: 'a.gguf', role: 'model', bytes: GIB }])).problem).toMatch(/Model M cannot be fetched: a\.gguf has no SHA-256 in the catalog, and a set is always verified/);
    expect(catalogSet(model(FILES, { gated: true })).problem).toMatch(/gated/);
    expect(catalogSet(model([{ path: 'mmproj.gguf', role: 'projector', bytes: GIB, sha256: sha(9) }])).problem).toMatch(/no file of the roles asked/);
    expect(catalogSet(model([{ path: 'weights.safetensors', role: 'model', bytes: GIB, sha256: sha(9) }])).problem).toMatch(/\.gguf/);
  });
});
