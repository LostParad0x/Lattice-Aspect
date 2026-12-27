import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { GpuFact, HardwareProfile } from '@shared/local-hardware';
import type { GgufFacts, SetView } from '@shared/local-models';
import type { HubListing } from '@shared/local-hub';
import type { CatalogReport } from '@shared/local-catalog';
import { HUB_PRIVACY_WORDS, openView, type HubSearch } from '@shared/local-hub-search';
import { HubSearchView, cardsOf, type HubViewProps } from '../LocalHubSearch';

/** Find a model on Hugging Face (2026-11-22): the place's states drawn from stand-in answers: before a search, results, a
 * failed search, a result open with its pick, a gated one, and a download under way. */

const GIB = 1024 ** 3;
const SHA = 'a'.repeat(40), H = 'b'.repeat(64);
const g: GpuFact = { id: 'n', name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia', vendorId: null, deviceId: '2702', driver: null, integrated: { value: false, source: 'vulkaninfo' }, dedicatedTotalBytes: { value: 16 * GIB, source: 'dxgi-registry' }, dedicatedUsedBytes: { value: 2 * GIB, source: 'gpu-counters' }, dedicatedFreeBytes: { value: 14 * GIB, source: 'gpu-counters' } };
const NV16: HardwareProfile = { at: '2026-11-22T10:00:00.000Z', tookMs: 1, platform: 'win32', gpus: [g], left: [], memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 30 * GIB, source: 'node-os' } }, routes: [], sources: [], notes: [] };
const file = (path: string, gib: number) => ({ path, bytes: Math.round(gib * GIB), sha256: H });
const LISTING: HubListing = { repo: 'someone/Model-9B-GGUF', revision: 'main', sha: SHA, gated: false, licence: 'apache-2.0', truncated: false, skipped: 0, stated: { contextTokens: 131072, parameters: 9_000_000_000 },
  files: [file('Model-9B-Q4_K_M.gguf', 5.3), file('Model-9B-Q6_K.gguf', 7.0), file('Model-9B-Q8_0.gguf', 9.5), file('mmproj-Model-9B-F16.gguf', 0.8)] };
const FACTS: GgufFacts = { version: 3, architecture: 'llama', name: 'Model 9B', sizeLabel: '9B', parameters: null, quantization: 'Q4_K_M', quantSource: 'header', contextLength: 131072, layers: 32, kvHeads: 4, keyLength: 128, valueLength: 128, tensorCount: 291, headerBytes: 900, splitCount: null, kind: 'model', notes: [] };
const TARGET = { folder: 'C:\\Users\\you\\Lattice Aspect\\models', inLibrary: false, drive: 'C:', freeBytes: 400 * GIB };
const OPEN = openView({ listing: LISTING, header: { file: 'Model-9B-Q4_K_M.gguf', facts: FACTS, readBytes: 1 }, hardware: NV16, target: TARGET });
const SEARCH: HubSearch = { term: '', sort: 'downloads', at: '2026-11-22T10:00:00.000Z', left: 1, skipped: 0, results: [
  { repo: 'someone/Model-9B-GGUF', author: 'someone', downloads: 7683660, likes: 6307, updatedAt: new Date(Date.now() - 3 * 86400_000).toISOString(), licence: 'apache-2.0', gated: false, parameters: 9_000_000_000, contextTokens: 131072, architecture: 'llama', task: 'text-generation' },
  { repo: 'meta/Locked-GGUF', author: 'meta', downloads: 20, likes: 10, updatedAt: null, licence: null, gated: 'manual', parameters: null, contextTokens: null, architecture: null, task: 'text-generation' },
] };
const CATALOG = { catalog: { engines: [], profiles: [], models: [{ id: 'q9', name: 'Qwen3.5 9B (Q4_K_M)', kind: 'text', contextTokens: 262144, licence: 'Apache-2.0', source: { kind: 'huggingface', repo: 'unsloth/Qwen3.5-9B-GGUF', revision: 'c'.repeat(40) }, files: [], origin: 'shipped', from: 'shipped' }] }, problems: [], folder: '', files: [], hardwareAt: null } as unknown as CatalogReport;
const draw = (p: Partial<HubViewProps>) => renderToStaticMarkup(createElement(HubSearchView, { sort: 'downloads', asked: '', ...p }));
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, '\'').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ');

describe('before a search, and the results', () => {
  it('the starting list: the catalog\'s own models, then the most downloaded GGUF repositories with Hugging Face\'s own figures', () => {
    const t = text(draw({ search: SEARCH, catalog: CATALOG }));
    expect(t).toContain('Find a model on Hugging Face');
    expect(t).toContain(HUB_PRIVACY_WORDS);
    // complete and true (review L9): the sort is sent too, and a saved token goes with a gated or private open
    expect(HUB_PRIVACY_WORDS).toContain('the sort and filter you picked');
    expect(HUB_PRIVACY_WORDS).toContain('With a saved token, opening a gated or private model signs in as you.');
    expect(t).toMatch(/In Lattice Aspect's catalog Qwen3\.5 9B \(Q4_K_M\) unsloth\/Qwen3\.5-9B-GGUF up to 262,144 tokens · licence Apache-2\.0 measured by Lattice Aspect/);
    expect(t).toMatch(/Most downloaded on Hugging Face Model-9B-GGUF by someone 9B parameters · up to 131,072 tokens · licence apache-2\.0 7\.7M downloads · 6\.3K likes · updated 3d ago/);
    expect(t).toContain('Locked-GGUF by meta licence not stated 20 downloads · 10 likes needs a Hugging Face sign-in');
    expect(t).toContain('1 image, video, speech or embedding repository was left out: Lattice Aspect sets up language models here.');
    expect(t).toContain('Downloads and likes are Hugging Face\'s own figures, as it reports them.');
    expect(draw({ search: SEARCH })).toContain('aria-pressed="true">Most downloaded');
  });

  it('a search\'s results, nothing found, a failed search, and while it asks', () => {
    expect(text(draw({ asked: 'model', search: { ...SEARCH, term: 'model' } }))).toContain('2 repositories for "model"');
    expect(text(draw({ asked: 'zzz', search: { ...SEARCH, term: 'zzz', results: [], left: 0 } }))).toContain('Nothing found for "zzz". Try a shorter word, such as a model\'s family: qwen, gemma, llama, mistral.');
    const failed = text(draw({ asked: 'qwen', searchError: 'Hugging Face could not be reached (no network, or the site is down). Nothing was read.' }));
    expect(failed).toContain('Hugging Face could not be searched: Hugging Face could not be reached (no network, or the site is down). Nothing was read.');
    expect(text(draw({ asked: 'qwen', busy: 'search' }))).toContain('Searching…');
  });
});

describe('Find a model (2026-11-24): what the model is for, the card judged for, and Back to results', () => {
  const r9700: GpuFact = { ...g, id: 'a', name: 'AMD Radeon AI PRO R9700', vendor: 'amd', deviceId: '7551', dedicatedTotalBytes: { value: 32 * GIB, source: 'dxgi-registry' }, dedicatedFreeBytes: { value: 31 * GIB, source: 'gpu-counters' } };
  const TWO: HardwareProfile = { ...NV16, gpus: [g, r9700] };
  it('the task filter: only the kinds this app runs, the rest named as not runnable here yet', () => {
    const html = draw({ search: SEARCH, task: 'vision' });
    expect(html).toContain('aria-label="What the model is for"');
    expect(html).toMatch(/aria-pressed="false"[^>]*>Any language model<.*aria-pressed="false"[^>]*>Chat and text<.*aria-pressed="true"[^>]*>Reads pictures too</);
    expect(text(html)).toContain('Not run by this place: makes pictures or video, speech, embeddings (picture and video models run in Image and video).');
    // the catalog's chat models are not offered under "Reads pictures too"
    expect(text(draw({ search: SEARCH, catalog: CATALOG, task: 'vision' }))).not.toContain('In Lattice Aspect\'s catalog');
  });
  it('one card: no switch, one line naming it and when its free memory was read; two: the one-click card\'s own switch', () => {
    const one = text(draw({ search: SEARCH, cardPlan: { cards: cardsOf(NV16), card: g.name }, hardwareAt: NV16.at }));
    expect(one).toMatch(/Judged for your NVIDIA GeForce RTX 4080 SUPER, its free memory as read .+ ago\./);
    expect(one).not.toContain('on the RTX 4080 SUPER');
    const two = draw({ search: SEARCH, cardPlan: { cards: cardsOf(TWO), card: r9700.name }, hardwareAt: NV16.at });
    expect(two).toContain('aria-label="The card fits are judged for"');
    expect(two).toMatch(/aria-checked="false"[^>]*>on the RTX 4080 SUPER<.*aria-checked="true"[^>]*>on the Radeon AI PRO R9700</);
    expect(text(two)).toContain('Chosen for you: each model you open is judged for the card with the most room for it.');
    expect(text(draw({ search: SEARCH, cardPlan: { cards: cardsOf(TWO), cardChosen: 'n', card: g.name } }))).toContain('You chose this card: every model you open is judged for it alone.');
  });
  it('a model\'s page in place of the list: Back to results at its top, a real button, the search and filters out of the way', () => {
    const html = draw({ opened: OPEN, asked: 'model', search: SEARCH, task: 'chat' });
    expect(html).toMatch(/^<section class="oc hf"[^>]*>.*<div class="hf-backbar"><button type="button" class="btn sm hf-back">/);
    expect(text(html)).toContain('Your search for "model" stays as it was.');
    expect(html).not.toContain('role="search"');
    expect(html).not.toContain('What the model is for');
    // the list's rows carry their repository, for focusing the row again on the way back
    expect(draw({ search: SEARCH })).toContain('data-repo="someone/Model-9B-GGUF"');
  });
});

describe('a result open', () => {
  it('its line and licence with the repository\'s page, the pick and why, each choice on this PC, and the two buttons', () => {
    const q6 = OPEN.choices.find((c) => c.label === 'Q6_K')!;
    expect(OPEN.pick?.id).toBe(q6.id);
    const html = draw({ opened: OPEN, choice: q6.id });
    const t = text(html);
    expect(t).toContain('Back to results');
    expect(t).toContain('Model-9B by someone · licence apache-2.0 · its page on Hugging Face');
    expect(html).toContain('href="https://huggingface.co/someone/Model-9B-GGUF" target="_blank" rel="noreferrer"');
    expect(t).toContain('9B parameters, as Hugging Face states it; the model keeps at most 131,072 tokens in mind (read from its file).');
    expect(t).toContain('Lattice Aspect would pick Q6_K: it is the largest choice that still keeps a long window on your NVIDIA GeForce RTX 4080 SUPER, 65,536 tokens with every layer on the card (estimate).');
    // the chosen file's box comes first, under the pick's reason; then every file as a row
    expect(t).toMatch(/would pick Q6_K.* Q6_K 7\.0 GiB Fits your NVIDIA GeForce RTX 4080 SUPER with 65,536 tokens of conversation in mind \(estimate\) An estimate: its size/);
    // each row in a few words: the longest window it keeps and how that is known
    expect(t).toMatch(/Its files: 3 choices, smallest first .*Q6_K Lattice Aspect's pick 7\.0 GiB 65,536 tokens of conversation · estimate/);
    expect(t).toContain('Q8_0 9.5 GiB 32,768 tokens of conversation · short · estimate');
    expect(t).toContain('Speed: not measured on this PC, so no figure is given.');
    expect(t).toContain('Into C:\\Users\\you\\Lattice Aspect\\models (made on the press and added to the model library): it needs 7.0 GiB, and C: has 400.0 GiB free.');
    expect(t).toContain('Licence: apache-2.0. Read it on the repository\'s page before you use the model.');
    expect(t).toContain('It also holds a vision projector (for picture input), which this place does not download');
    expect(html).toMatch(/<button type="button" class="btn primary oc-go">Download and set up<\/button><button type="button" class="btn">Download<\/button>/);
    // the licence and its link come before the buttons
    expect(t.indexOf('Licence: apache-2.0')).toBeLessThan(t.indexOf('Download and set up'));
  });

  it('gated: directs to optional read-only token when unauthenticated, and offers choices when authenticated', () => {
    const gated = openView({ listing: { ...LISTING, gated: 'manual' }, header: null, hardware: NV16, target: TARGET });
    const t = text(draw({ opened: gated, choice: gated.choices[0]!.id }));
    expect(t).toContain('This repository is gated: accept its terms on Hugging Face and connect a read-only Hugging Face token under Local models › Models.');
    expect(t).not.toContain('Download and set up');
    const gatedAuthed = openView({ listing: { ...LISTING, gated: 'manual' }, header: { file: 'Model-9B-Q4_K_M.gguf', facts: FACTS, readBytes: 1 }, hardware: NV16, target: TARGET, authenticated: true });
    const tAuthed = text(draw({ opened: gatedAuthed, choice: gatedAuthed.pick!.id }));
    expect(tAuthed).toContain('This repository is gated: your saved Hugging Face token will be sent to huggingface.co only.');
    expect(tAuthed).toContain('Download and set up');
  });

  it('downloading: the set\'s progress in place with Cancel, and both buttons wait', () => {
    const q6 = OPEN.choices.find((c) => c.label === 'Q6_K')!;
    const set: SetView = { id: 's1', state: 'running', repo: OPEN.repo, revision: SHA, from: 'Hugging Face\'s file list', folder: TARGET.folder, dir: `${TARGET.folder}\\someone--Model-9B-GGUF`, files: [{ path: 'Model-9B-Q6_K.gguf', bytes: 7 * GIB, sha256: H, state: 'downloading' }], current: 0, totalBytes: 7 * GIB, doneBytes: 2 * GIB, startedAt: '2026-11-22T10:00:00.000Z' };
    const html = draw({ opened: OPEN, choice: q6.id, set });
    expect(text(html)).toContain('Downloading the set: someone/Model-9B-GGUF · file 1 of 1');
    expect(html).toMatch(/<button type="button" class="btn primary oc-go" disabled="">Download and set up<\/button><button type="button" class="btn" disabled="">Download<\/button>/);
    expect(text(html)).toContain('Cancel');
    expect(text(draw({ opened: OPEN, choice: q6.id, refusal: 'There is not enough free space on C: for Model-9B (Q6_K).' }))).toContain('There is not enough free space on C: for Model-9B (Q6_K).');
  });
});
