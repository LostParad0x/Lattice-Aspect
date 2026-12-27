import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { testApp, call, NO_PAGE_KEY } from './helpers.js';
import { hubHeader, hubSearch, searchFrom } from '../local/hub.js';
import { parseGgufHeader } from '../local/gguf.js';
import { ModelLibrary, type DriveSpace } from '../local/models.js';
import { OneClick, oneClickSteps, type OneClickDeps, type OneClickSteps } from '../local/oneclick.js';
import { localCatalog, localHardware, oneClickDeps } from '../local/routes.js';
import type { HardwareProfiler } from '../local/hardware.js';
import { ONECLICK_STEPS, type OneClickRunView } from '../../shared/local-oneclick.js';
import { launchChoice } from '../../shared/local-assessment-view.js';
import type { GpuFact, HardwareProfile } from '../../shared/local-hardware.js';

/**
 * Find a model on Hugging Face (2026-11-22): the search and the first-megabyte read against a stand-in HTTP server on
 * 127.0.0.1 that this test starts and closes (recorded answers in Hugging Face's shape), the three routes behind the module's
 * guards, Download through the set download, and Download and set up through the one-press run with a model that is not in
 * the catalog. Nothing reaches the network; no model server is started; every file is written under the test's own folders.
 */

const GIB = 1024 ** 3;
const REPO = 'someone/Tiny-8B-GGUF', REV = 'c'.repeat(40);
const servers: http.Server[] = [], libraries: ModelLibrary[] = [], runs: OneClick[] = [];
afterEach(async () => {
  for (const r of runs.splice(0)) await r.shutdown();
  for (const l of libraries.splice(0)) await l.shutdown().catch(() => undefined);
  for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise<void>(r => s.close(() => r())); }
});
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** The start of a GGUF file as llama.cpp writes it: general.architecture, then the architecture's facts, then the tokenizer's
 * list, which claims more than the first megabyte holds (so the read stops there, as on a real file). */
function gguf(fill: number, seed: number, interval?: number): Buffer {
  const parts: Buffer[] = [];
  const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  const u64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
  const str = (s: string) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);
  const kv: Array<[string, Buffer]> = [
    ['general.architecture', Buffer.concat([u32(8), str('llama')])], ['general.name', Buffer.concat([u32(8), str('Tiny 8B')])],
    ['llama.block_count', Buffer.concat([u32(4), u32(32)])], ['llama.context_length', Buffer.concat([u32(4), u32(131072)])], ['llama.embedding_length', Buffer.concat([u32(4), u32(4096)])],
    ['llama.attention.head_count', Buffer.concat([u32(4), u32(32)])], ['llama.attention.head_count_kv', Buffer.concat([u32(4), u32(8)])],
    ...(interval ? [['llama.full_attention_interval', Buffer.concat([u32(4), u32(interval)])] as [string, Buffer]] : []),
    ['tokenizer.ggml.tokens', Buffer.concat([u32(9), u32(8), u64(500_000)])],
  ];
  parts.push(Buffer.from('GGUF'), u32(3), u64(291), u64(kv.length));
  for (const [k, v] of kv) parts.push(str(k), v);
  const head = Buffer.concat(parts);
  return Buffer.concat([head, Buffer.from(Array.from({ length: fill }, (_, i) => (i * seed + seed) & 0xff))]);
}
const Q4 = gguf(40_000, 3), Q8 = gguf(70_000, 5), PROJ = Buffer.from('mmproj bytes');
const FILES: Record<string, Buffer> = { 'Tiny-8B-Q4_K_M.gguf': Q4, 'Tiny-8B-Q8_0.gguf': Q8, 'mmproj-Tiny-8B-F16.gguf': PROJ };
const LISTING = { id: REPO, sha: REV, gated: false, tags: ['gguf', 'license:mit'], gguf: { total: 8_030_261_248, architecture: 'llama', context_length: 131072, chat_template: '{{ x }}' },
  siblings: [{ rfilename: 'README.md', size: 10 }, ...Object.entries(FILES).map(([p, b]) => ({ rfilename: p, size: b.length, lfs: { sha256: sha(b), size: b.length } }))] };
/** A search answer as Hugging Face gives it (2026-11-22): a language model, a gated one, an image model, an entry with
 * fields missing, and one that is not a repository at all. */
const SEARCH = [
  { _id: '1', id: REPO, author: 'someone', gated: false, lastModified: '2026-11-12T02:15:52.000Z', likes: 6307, downloads: 7683660, gguf: LISTING.gguf, tags: ['gguf', 'license:apache-2.0'], pipeline_tag: 'text-generation' },
  { _id: '2', id: 'meta/Locked-GGUF', author: 'meta', gated: 'manual', likes: 10, downloads: 20, tags: ['gguf'], pipeline_tag: 'text-generation' },
  { _id: '3', id: 'pix/Flux-GGUF', author: 'pix', gated: false, likes: 1, downloads: 2, tags: ['gguf'], pipeline_tag: 'text-to-image' },
  { _id: '4', id: 'bare/Thing-GGUF' },
  { _id: '5', id: 'not a repo' },
];

interface Seen { url: string; path: string; range?: string; auth?: string; cookie?: string }
async function standin(over: { listing?: unknown; search?: unknown; redirectTo?: string; listings?: Record<string, unknown> } = {}): Promise<{ base: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const url = req.url ?? '/', p = decodeURIComponent(url.split('?')[0]!);
    seen.push({ url, path: p, ...(req.headers.range ? { range: req.headers.range } : {}), ...(req.headers.authorization ? { auth: req.headers.authorization } : {}), ...(req.headers.cookie ? { cookie: req.headers.cookie } : {}) });
    const json = (b: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(b));
    if (p === '/api/models') return void json(over.search ?? SEARCH);
    if (p === `/api/models/${REPO}`) return void json(over.listing ?? LISTING);
    if (over.listings?.[p]) return void json(over.listings[p]);
    const resolve = `/${REPO}/resolve/${REV}/`;
    if (p.startsWith(resolve)) return void res.writeHead(302, { location: over.redirectTo ?? `/storage/${encodeURIComponent(p.slice(resolve.length))}` }).end();
    const b = p.startsWith('/storage/') ? FILES[p.slice('/storage/'.length)] : undefined;
    if (!b) return void res.writeHead(404).end();
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    const start = m ? Number(m[1]) : 0, end = m && m[2] ? Math.min(Number(m[2]), b.length - 1) : b.length - 1, part = b.subarray(start, end + 1);
    res.writeHead(m ? 206 : 200, { 'content-length': part.length, ...(m ? { 'content-range': `bytes ${start}-${end}/${b.length}` } : {}) }).end(part);
  });
  servers.push(server);
  const port = await new Promise<number>(r => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)));
  return { base: `http://127.0.0.1:${port}`, seen };
}
const DRIVE: DriveSpace = { freeBytes: 500 * GIB, totalBytes: 1000 * GIB };
const library = (dataDir: string, base: string, more: Partial<ConstructorParameters<typeof ModelLibrary>[0]> = {}) => { const l = new ModelLibrary({ dataDir, drive: async () => DRIVE, allowLoopbackHttp: true, hubBase: base, ...more }); libraries.push(l); return l; };
const gpu: GpuFact = { id: 'nvidia-2702', name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia', vendorId: null, deviceId: '2702', driver: null, integrated: { value: false, source: 'vulkaninfo' }, dedicatedTotalBytes: { value: 16 * GIB, source: 'dxgi-registry' }, dedicatedUsedBytes: { value: 2 * GIB, source: 'gpu-counters' }, dedicatedFreeBytes: { value: 14 * GIB, source: 'gpu-counters' } };
const NV16: HardwareProfile = { at: new Date().toISOString(), tookMs: 1, platform: 'win32', gpus: [gpu], left: [], memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 30 * GIB, source: 'node-os' } }, routes: [], sources: [], notes: [] };

describe('the search', () => {
  it('asks the term, GGUF only, at most 30, with nothing personal; reads each repository field by field and leaves out what is not a language model', async () => {
    const s = await standin();
    const r = await hubSearch(' tiny ', 'downloads', { hubBase: s.base, now: () => Date.parse('2026-11-22T10:00:00Z'), catalog: new Map([[REPO.toLowerCase(), 'Tiny 8B (Q4_K_M)']]) });
    expect(s.seen.map(x => x.url)).toEqual(['/api/models?search=tiny&filter=gguf&sort=downloads&direction=-1&limit=30&expand[]=author&expand[]=downloads&expand[]=likes&expand[]=lastModified&expand[]=gated&expand[]=tags&expand[]=pipeline_tag&expand[]=gguf']);
    expect(s.seen[0]!.auth).toBeUndefined();
    expect(s.seen[0]!.cookie).toBeUndefined();
    expect(r).toEqual({ term: 'tiny', sort: 'downloads', at: '2026-11-22T10:00:00.000Z', left: 1, skipped: 1, results: [
      { repo: REPO, author: 'someone', downloads: 7683660, likes: 6307, updatedAt: '2026-11-12T02:15:52.000Z', licence: 'apache-2.0', gated: false, parameters: 8_030_261_248, contextTokens: 131072, architecture: 'llama', task: 'text-generation', catalog: 'Tiny 8B (Q4_K_M)' },
      { repo: 'meta/Locked-GGUF', author: 'meta', downloads: 20, likes: 10, updatedAt: null, licence: null, gated: 'manual', parameters: null, contextTokens: null, architecture: null, task: 'text-generation' },
      { repo: 'bare/Thing-GGUF', author: 'bare', downloads: null, likes: null, updatedAt: null, licence: null, gated: false, parameters: null, contextTokens: null, architecture: null, task: null },
    ] });
    // recently updated sorts by lastModified; a term that is not one is refused before anything is asked
    await hubSearch('', 'updated', { hubBase: s.base });
    expect(s.seen[1]!.url).toMatch(/^\/api\/models\?filter=gguf&sort=lastModified&/);
    await expect(hubSearch('a&b', 'downloads', { hubBase: s.base })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(s.seen).toHaveLength(2);
    expect(() => searchFrom({ not: 'a list' }, '', 'downloads', '')).toThrow('not a list of models');
  });

  it('the task filter (2026-11-24): the route sends Hugging Face\'s own pipeline_tag by name and nothing more; each filter keeps its own starting list', async () => {
    const s = await standin();
    const h = testApp();
    h.ctx.localModels = library(h.config.dataDir, s.base, { pause: h.ctx.pause });
    const owner = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
    const vision = (await call(h.app, 'POST', '/api/local/models/hub/search', { term: 'tiny', task: 'vision' }, owner)).json;
    expect(vision).toMatchObject({ term: 'tiny', task: 'vision' });
    const asked = new URL(s.seen[0]!.url, 'http://x');
    // exactly the search words, the GGUF filter, the task, the sort and the fields shown: nothing about this PC
    expect([...new Set(asked.searchParams.keys())]).toEqual(['search', 'filter', 'pipeline_tag', 'sort', 'direction', 'limit', 'expand[]']);
    expect([asked.searchParams.get('search'), asked.searchParams.get('filter'), asked.searchParams.get('pipeline_tag')]).toEqual(['tiny', 'gguf', 'image-text-to-text']);
    // what the privacy line names (L9): the words, the sort and the filter the person picked; the rest is fixed by the app
    expect([asked.searchParams.get('sort'), asked.searchParams.get('direction'), asked.searchParams.get('limit')]).toEqual(['downloads', '-1', '30']);
    await call(h.app, 'POST', '/api/local/models/hub/search', { term: 'tiny', sort: 'updated', task: 'chat' }, owner);
    expect(new URL(s.seen.at(-1)!.url, 'http://x').searchParams.get('sort')).toBe('lastModified');
    s.seen.pop();
    expect(s.seen[0]!.auth).toBeUndefined();
    expect(s.seen[0]!.cookie).toBeUndefined();
    // a task that is not one offered is sent as no filter at all, never passed through
    await call(h.app, 'POST', '/api/local/models/hub/search', { term: 'tiny', task: 'text-to-image&x=1' }, owner);
    expect(new URL(s.seen[1]!.url, 'http://x').searchParams.has('pipeline_tag')).toBe(false);
    // the starting list is kept per sort and task: "Chat and text" asks once, then answers from its copy
    await call(h.app, 'POST', '/api/local/models/hub/search', { task: 'chat' }, owner);
    expect((await call(h.app, 'POST', '/api/local/models/hub/search', { task: 'chat' }, owner)).json).toMatchObject({ cached: true, task: 'chat' });
    expect((await call(h.app, 'POST', '/api/local/models/hub/search', {}, owner)).json.cached).toBeUndefined();
    expect(s.seen.filter((x) => x.path === '/api/models')).toHaveLength(4);
  });
});

describe('the first megabyte of a model file', () => {
  it('follows Hugging Face\'s redirect to its storage, asks a Range of one megabyte, and reads the layer facts from it', async () => {
    const s = await standin();
    const h = await hubHeader(REPO, REV, 'Tiny-8B-Q4_K_M.gguf', { hubBase: s.base });
    expect(s.seen.map(x => [x.path, x.range])).toEqual([[`/${REPO}/resolve/${REV}/Tiny-8B-Q4_K_M.gguf`, 'bytes=0-1048575'], ['/storage/Tiny-8B-Q4_K_M.gguf', 'bytes=0-1048575']]);
    expect(h.problem).toBeUndefined();
    expect(h.facts).toMatchObject({ architecture: 'llama', name: 'Tiny 8B', contextLength: 131072, layers: 32, kvHeads: 8, keyLength: 128, valueLength: 128, parameters: null });
    // a redirect to another host is not followed; a file that is not a GGUF of the repository is not asked
    const away = await standin({ redirectTo: 'https://elsewhere.example/file.gguf' });
    expect((await hubHeader(REPO, REV, 'Tiny-8B-Q4_K_M.gguf', { hubBase: away.base })).problem).toBe('Hugging Face sent the file somewhere Lattice Aspect does not follow');
    expect(away.seen).toHaveLength(1);
    expect((await hubHeader(REPO, REV, '../x.gguf', { hubBase: away.base })).problem).toMatch(/not a GGUF file/);
    expect(away.seen).toHaveLength(1);
  });

  it('a hybrid model (full_attention_interval, as qwen35 writes it): only its attention layers keep a KV cache, and the facts count those', () => {
    const p = parseGgufHeader(gguf(1000, 7, 4), { cap: 1024 * 1024, partial: true });
    expect(p.kind).toBe('ok');
    if (p.kind !== 'ok') return;
    // 8 of the 32 layers have attention: 8 KV heads over 8 layers is 2 a layer on average
    expect(p.facts).toMatchObject({ layers: 32, kvHeads: 2, keyLength: 128 });
    expect(p.facts.notes).toContain('Only every 4th layer has attention: 8 of its 32 layers keep a KV cache, so the estimate counts those (the others\' small fixed state is not counted).');
  });
});

describe('the routes', () => {
  it('search, open and Download hold the page key, the approval token and the Origin; Download takes the files from the result opened', async () => {
    const s = await standin();
    const h = testApp();
    const lib = library(h.config.dataDir, s.base, { pause: h.ctx.pause });
    h.ctx.localModels = lib;
    const owner = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
    for (const headers of [{ ...owner, ...NO_PAGE_KEY }, { origin: 'http://127.0.0.1:4871' }, { 'x-agentic-os-approval': h.ctx.orchestration.approvalToken }]) {
      expect((await call(h.app, 'POST', '/api/local/models/hub/search', { term: 'tiny' }, headers)).status).toBe(403);
      expect((await call(h.app, 'POST', '/api/local/models/hub/open', { repo: REPO }, headers)).status).toBe(403);
      expect((await call(h.app, 'POST', '/api/local/models/hub/get', { repo: REPO, revision: REV, choice: '/Tiny-8B-Q4_K_M' }, headers)).status).toBe(403);
    }
    expect(s.seen).toHaveLength(0);
    // the starting list is asked once while the service runs
    const first = (await call(h.app, 'POST', '/api/local/models/hub/search', {}, owner)).json;
    expect([first.term, first.results[0].repo, first.cached]).toEqual(['', REPO, undefined]);
    expect((await call(h.app, 'POST', '/api/local/models/hub/search', {}, owner)).json).toMatchObject({ cached: true });
    expect(s.seen.filter(x => x.path === '/api/models')).toHaveLength(1);
    // open: the file list and one file's first megabyte; each choice judged on the hardware reading held (none here)
    const opened = await call(h.app, 'POST', '/api/local/models/hub/open', { repo: REPO }, owner);
    expect(opened.json).toMatchObject({ repo: REPO, sha: REV, licence: 'mit', max: { tokens: 131072, from: 'header' }, header: { file: 'Tiny-8B-Q4_K_M.gguf', read: true }, projectors: 1, pick: null,
      target: { folder: path.join(h.config.paths!.home, 'Lattice Aspect', 'models'), inLibrary: false } });
    expect(opened.json.choices.map((c: { label: string }) => c.label)).toEqual(['Q4_K_M', 'Q8_0']);
    // Download while paused: nothing is made; then the choice's own file, into the folder the one-press setup uses
    await h.ctx.pause.setLevel('hold', 'test');
    expect((await call(h.app, 'POST', '/api/local/models/hub/get', { repo: REPO, revision: REV, choice: '/Tiny-8B-Q8_0' }, owner)).json).toMatchObject({ code: 'PAUSED' });
    await h.ctx.pause.setLevel('off', 'test');
    expect(fs.existsSync(path.join(h.config.paths!.home, 'Lattice Aspect'))).toBe(false);
    expect((await call(h.app, 'POST', '/api/local/models/hub/get', { repo: REPO, revision: 'main', choice: '/Tiny-8B-Q8_0' }, owner)).json).toMatchObject({ code: 'BAD_REQUEST' });
    const got = await call(h.app, 'POST', '/api/local/models/hub/get', { repo: REPO, revision: REV, choice: '/Tiny-8B-Q8_0', files: [{ path: 'mmproj-Tiny-8B-F16.gguf', bytes: 12, sha256: 'd'.repeat(64) }] }, owner);
    expect(got.json).toMatchObject({ state: 'running', repo: REPO, revision: REV, files: [{ path: 'Tiny-8B-Q8_0.gguf', bytes: Q8.length, sha256: sha(Q8) }] });
    await lib.settledSet();
    const models = path.join(h.config.paths!.home, 'Lattice Aspect', 'models');
    expect(lib.list()).toEqual([models]);
    expect(lib.setView()).toMatchObject({ state: 'done' });
    expect(fs.readFileSync(path.join(models, 'someone--Tiny-8B-GGUF', 'Tiny-8B-Q8_0.gguf')).equals(Q8)).toBe(true);
    expect(fs.existsSync(path.join(models, 'someone--Tiny-8B-GGUF', 'mmproj-Tiny-8B-F16.gguf'))).toBe(false);
    expect(s.seen.some(x => x.auth || x.cookie)).toBe(false);
  });
});

describe('Download and set up', () => {
  it('the press names a choice of the result opened; the one-press run carries its files and sets it up at the longest window that fits', async () => {
    const s = await standin();
    const h = testApp(), home = h.config.paths!.home;
    const lib = library(h.config.dataDir, s.base, { pause: h.ctx.pause });
    h.ctx.localModels = lib;
    const deps = (): OneClickDeps => ({ ...oneClickDeps(h.ctx), hardware: () => NV16, catalog: () => localCatalog(h.ctx).report(NV16), drive: async () => DRIVE });
    const calls: string[] = [];
    const steps: OneClickSteps = { run: Object.fromEntries(ONECLICK_STEPS.map(id => [id, async () => { calls.push(id); return { detail: `${id} done.` }; }])) as OneClickSteps['run'], cancel: async () => undefined };
    h.ctx.localOneClick = new OneClick({ dataDir: h.config.dataDir, steps, deps });
    runs.push(h.ctx.localOneClick);
    const owner = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
    await call(h.app, 'POST', '/api/local/models/hub/open', { repo: REPO }, owner);
    expect((await call(h.app, 'POST', '/api/local/oneclick/start', { hub: { repo: REPO, revision: 'main', choice: 'x' } }, owner)).json).toMatchObject({ code: 'BAD_REQUEST' });
    const started = await call(h.app, 'POST', '/api/local/oneclick/start', { hub: { repo: REPO, revision: REV, choice: '/Tiny-8B-Q8_0' }, another: true }, owner);
    // by the layer facts read (128 KiB of context a token at f16), 65,536 tokens fit the 16 GiB card (8 GiB) and the file's
    // own limit, 131,072, does not (16 GiB): the longest that fits is the one set
    expect(started.json).toMatchObject({ state: 'running', model: { id: `hf:${REPO}:/Tiny-8B-Q8_0`, name: 'Tiny-8B' }, window: 65536, hub: { repo: REPO, revision: REV, label: 'Q8_0', files: [{ path: 'Tiny-8B-Q8_0.gguf', bytes: Q8.length, sha256: sha(Q8) }] }, folders: { models: path.join(home, 'Lattice Aspect', 'models') } });
    await h.ctx.localOneClick.settled();
    expect(calls).toEqual([...ONECLICK_STEPS]);
    // the real folders and model steps with that run: the models folder made and added, the file fetched as a set
    const run = (await call(h.app, 'GET', '/api/local/oneclick')).json.run as OneClickRunView;
    const real = oneClickSteps(deps), ctx = { run, facts: {}, signal: new AbortController().signal, progress: () => undefined };
    expect(await real.run.folders(ctx)).toMatchObject({ detail: expect.stringContaining(path.join(home, 'Lattice Aspect', 'models')) });
    const out = await real.run.model(ctx);
    const file = path.join(home, 'Lattice Aspect', 'models', 'someone--Tiny-8B-GGUF', 'Tiny-8B-Q8_0.gguf');
    expect(out).toEqual({ detail: expect.stringMatching(/^1 file saved and verified\./), facts: { modelPath: file } });
    expect(fs.readFileSync(file).equals(Q8)).toBe(true);
    // pressed again with the file there, the model step is skipped
    expect(await real.run.model(ctx)).toEqual({ skipped: `Its files are already in the model library: ${file}.`, facts: { modelPath: file } });
  });

  it('a catalog model\'s file is set up as that catalog model when the plan offers it, and never swapped for another when it does not', async () => {
    // two shipped catalog files as their repositories list them (sizes and hashes from the shipped catalog; nothing is served)
    const listing = (sha: string, path: string, bytes: number, hash: string) => ({ sha, gated: false, siblings: [{ rfilename: path, size: bytes, lfs: { sha256: hash, size: bytes } }] });
    const Q4B = { repo: 'unsloth/Qwen3.5-4B-GGUF', path: 'Qwen3.5-4B-Q4_K_M.gguf', bytes: 2740937888, hash: '00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4' };
    const Q27 = { repo: 'Frosty40/Qwen3.8-27B-GGUF', path: 'Qwen3.8-27B-Q6_K-QKV8-MTP.gguf', bytes: 23183967552, hash: '0e9a210bd50b2c057add16bb2a7388a3ac8d9c47de040b8b6c397a1417ec28fb' };
    const catalogModels = localCatalog(testApp().ctx).read().catalog.models;
    const revOf = (repo: string) => { const m = catalogModels.find((x) => x.source.kind === 'huggingface' && x.source.repo === repo)!; return m.source.kind === 'huggingface' ? m.source.revision : ''; };
    const s = await standin({ listings: { [`/api/models/${Q4B.repo}`]: listing(revOf(Q4B.repo), Q4B.path, Q4B.bytes, Q4B.hash), [`/api/models/${Q27.repo}`]: listing(revOf(Q27.repo), Q27.path, Q27.bytes, Q27.hash) } });
    const press = async (m: typeof Q4B) => {
      const h = testApp();
      h.ctx.localModels = library(h.config.dataDir, s.base, { pause: h.ctx.pause });
      const steps: OneClickSteps = { run: Object.fromEntries(ONECLICK_STEPS.map(id => [id, async () => ({ detail: `${id} done.` })])) as OneClickSteps['run'], cancel: async () => undefined };
      h.ctx.localOneClick = new OneClick({ dataDir: h.config.dataDir, steps, deps: () => ({ ...oneClickDeps(h.ctx), hardware: () => NV16, catalog: () => localCatalog(h.ctx).report(NV16), drive: async () => DRIVE }) });
      runs.push(h.ctx.localOneClick);
      const owner = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
      return (await call(h.app, 'POST', '/api/local/oneclick/start', { hub: { repo: m.repo, revision: revOf(m.repo), choice: `/${m.path.replace(/\.gguf$/, '')}` }, another: true }, owner)).json;
    };
    // the 4B fits the 16 GiB card and is among the plan's suggestions: set up as the catalog model, with its measured profiles
    expect(await press(Q4B)).toMatchObject({ state: 'running', model: { id: 'qwen35-4b-q4km' } });
    // the 27B does not fit it by size, so the plan does not offer it. Since the estimator's branch (afe85275), one-click
    // blocks when no window down to 4,096 fits plainly: it is refused in those words, naming the card, and never swapped for
    // another model (no run starts)
    const big = await press(Q27);
    expect(big).toMatchObject({ code: 'CONFLICT', error: expect.stringMatching(/^No window fits your NVIDIA GeForce RTX 4080 SUPER plainly: 4,096 tokens is unlikely to fit\./) });
    expect(JSON.stringify(big)).not.toMatch(/qwen35-4b|Qwen3\.5/);
    // the model page for the same file on the same card (MG1, 2026-11-25): "Too large for this PC", no set-up offered, in
    // one-click's own first sentence; what it would hand the press carries no window, so the route refuses as above
    const h = testApp();
    h.ctx.localModels = library(h.config.dataDir, s.base, { pause: h.ctx.pause });
    localHardware(h.ctx, { latest: () => NV16, read: async () => NV16 } as unknown as HardwareProfiler);
    const owner = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
    const opened = (await call(h.app, 'POST', '/api/local/models/hub/open', { repo: Q27.repo }, owner)).json;
    const page = opened.assessment;
    expect(page.says).toBe('Too large for this PC');
    expect(page.launch).toMatchObject({ blocked: true, window: null });
    expect(page.launch.says).toMatch(/^No window fits your NVIDIA GeForce RTX 4080 SUPER plainly: 4,096 tokens is unlikely to fit, so Download and set up is not offered\./);
    const sent = launchChoice({ repo: Q27.repo, revision: opened.sha, choice: page.launch.choice }, page);
    expect(sent).not.toHaveProperty('window');
    expect(sent.hub.choice).toBe(`/${Q27.path.replace(/\.gguf$/, '')}`);
    const steps: OneClickSteps = { run: Object.fromEntries(ONECLICK_STEPS.map(id => [id, async () => ({ detail: `${id} done.` })])) as OneClickSteps['run'], cancel: async () => undefined };
    h.ctx.localOneClick = new OneClick({ dataDir: h.config.dataDir, steps, deps: () => ({ ...oneClickDeps(h.ctx), hardware: () => NV16, catalog: () => localCatalog(h.ctx).report(NV16), drive: async () => DRIVE }) });
    runs.push(h.ctx.localOneClick);
    expect((await call(h.app, 'POST', '/api/local/oneclick/start', sent, owner)).json).toMatchObject({ code: 'CONFLICT', error: expect.stringMatching(/^No window fits your NVIDIA GeForce RTX 4080 SUPER plainly: 4,096 tokens is unlikely to fit\./) });
  });
});
