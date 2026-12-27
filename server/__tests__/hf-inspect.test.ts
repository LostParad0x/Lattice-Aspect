import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { tmpDir } from './helpers.js';
import { HfRevisionCache, cacheFileNameForKey } from '../local/hf-cache.js';
import { hfInspectRepo, parseRateLimitHeaders } from '../local/hf-inspect.js';
import { analyzeHuggingFaceRepo } from '../../shared/local-hf-analyzer.js';

const SHA1 = '1'.repeat(40);
const SHA2 = '2'.repeat(40);

const dirs: string[] = [];
const servers: http.Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
  for (const d of dirs.splice(0)) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch { /* OS cleanup */ }
  }
});
const makeDataDir = () => { const d = tmpDir('aos-hf-inspect-'); dirs.push(d); return d; };

async function startStandin(handler: http.RequestListener): Promise<string> {
  const srv = http.createServer(handler);
  servers.push(srv);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const addr = srv.address() as { port: number };
  return `http://127.0.0.1:${addr.port}`;
}

describe('HfRevisionCache — safety, revision keying, and LRU eviction', () => {
  it('stores entries under fixed 32-hex hashed filenames and hits only on exact commit sha', () => {
    const data = makeDataDir();
    let tick = 1_700_000_000_000;
    const cache = new HfRevisionCache({ dataDir: data, maxEntries: 2, now: () => (tick += 1000) });

    expect(cacheFileNameForKey('owner/repo@' + SHA1)).toMatch(/^[0-9a-f]{32}\.json$/);
    expect(cache.get('owner/repo', SHA1)).toBeNull();

    const baseInsp = { repo: 'owner/repo', sha: SHA1, siblings: [] };
    expect(cache.put({ repo: 'owner/repo', sha: SHA1, inspection: baseInsp, metadataSources: ['hf-api'], fetchNotes: [] })).toBe(true);
    expect(cache.get('owner/repo', SHA1)?.sha).toBe(SHA1);
    expect(cache.get('owner/repo', SHA2)).toBeNull(); // Different sha -> miss

    // Add 2 more entries to trigger LRU eviction (maxEntries: 2)
    cache.put({ repo: 'owner/repo2', sha: SHA1, inspection: { repo: 'owner/repo2', sha: SHA1, siblings: [] }, metadataSources: [], fetchNotes: [] });
    cache.put({ repo: 'owner/repo3', sha: SHA1, inspection: { repo: 'owner/repo3', sha: SHA1, siblings: [] }, metadataSources: [], fetchNotes: [] });
    expect(cache.stats().entries).toBe(2);
  });

  it('returns null safely on corrupted, oversized, or inner-invalid cache files (L1) and isolates skipGgufHeader (L3) & prunes orphan refs (L2)', () => {
    const data = makeDataDir();
    let tick = 1_700_000_000_000;
    const cache = new HfRevisionCache({ dataDir: data, maxEntries: 1, maxEntryBytes: 1024, now: () => (tick += 1000) });
    const dir = cache.folder();
    const fname = cacheFileNameForKey(`owner/broken@${SHA1}`);
    const shard = path.join(dir, fname.slice(0, 2));
    fs.mkdirSync(shard, { recursive: true });
    const file = path.join(shard, fname);
    fs.writeFileSync(file, '{ not valid json');
    expect(cache.get('owner/broken', SHA1)).toBeNull();

    fs.writeFileSync(file, 'x'.repeat(2048));
    expect(cache.get('owner/broken', SHA1)).toBeNull();

    // L1: valid outer JSON envelope, but invalid inner inspection object -> rejected & self-healed
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      key: `owner/broken@${SHA1}`,
      repo: 'owner/broken',
      sha: SHA1,
      cachedAt: '2026-11-23T00:00:00Z',
      inspection: { repo: 123, siblings: 'not-an-array' },
      metadataSources: [],
      fetchNotes: [],
    }));
    expect(cache.get('owner/broken', SHA1)).toBeNull();
    expect(fs.existsSync(file)).toBe(false);

    // L3: entry stored with skippedGgufHeader=true must NOT satisfy requireGgufHeader=true
    expect(cache.put({
      repo: 'owner/gguf-repo',
      sha: SHA1,
      inspection: { repo: 'owner/gguf-repo', sha: SHA1, siblings: [] },
      metadataSources: ['hf-api'],
      fetchNotes: [],
      skippedGgufHeader: true,
    })).toBe(true);
    expect(cache.get('owner/gguf-repo', SHA1)).not.toBeNull();
    expect(cache.get('owner/gguf-repo', SHA1, { requireGgufHeader: true })).toBeNull();

    // L2: inserting a 2nd entry evicts the 1st AND prunes its orphaned .ref.json pointer
    expect(cache.put({
      repo: 'owner/newer-repo',
      sha: SHA2,
      inspection: { repo: 'owner/newer-repo', sha: SHA2, siblings: [] },
      metadataSources: ['hf-api'],
      fetchNotes: [],
    })).toBe(true);
    expect(cache.getLatest('owner/gguf-repo')).toBeNull();
    const refFiles: string[] = [];
    for (const sub of fs.readdirSync(dir)) {
      const subDir = path.join(dir, sub);
      if (!fs.statSync(subDir).isDirectory()) continue;
      for (const f of fs.readdirSync(subDir)) {
        if (f.endsWith('.ref.json')) refFiles.push(f);
      }
    }
    expect(refFiles).toHaveLength(1);
  });
});

describe('hfInspectRepo — security, revisions (M8), rate limits, malformed metadata, and caching (mocked stand-in)', () => {
  it('rejects arbitrary destinations, non-HF URLs, path traversal, and invalid revisions (M8) before any network request', async () => {
    let calls = 0;
    const fakeFetch = async () => { calls += 1; return new Response('{}', { status: 200 }); };
    for (const bad of [
      'https://example.com/owner/repo',
      'http://huggingface.co/owner/repo',
      'https://huggingface.co/datasets/org/ds',
      '../etc/passwd',
      'owner/repo/../../secret',
      'http://127.0.0.1:4871/api/health',
      'https://huggingface.co/org/model/tree/refs%2Fpr%2F5',
    ]) {
      await expect(hfInspectRepo(bad, { fetch: fakeFetch })).rejects.toThrow();
    }
    await expect(hfInspectRepo('org/model', { revision: 'refs%2Fpr%2F5', fetch: fakeFetch })).rejects.toThrow();
    expect(calls).toBe(0);
  });

  it('inspects Diffusers top-level model_index.json and PEFT adapter_config.json, caches by repo@sha, and blocks evil redirects', async () => {
    const requested: string[] = [];
    const base = await startStandin((req, res) => {
      requested.push(req.url ?? '');
      if (req.url === '/api/models/org/flux-test?blobs=true') {
        res.writeHead(200, { 'content-type': 'application/json', ratelimit: '"api";r=490;t=295', 'ratelimit-policy': '"api";q=500;w=300' });
        res.end(JSON.stringify({
          id: 'org/flux-test',
          sha: SHA1,
          gated: false,
          pipeline_tag: 'text-to-image',
          library_name: 'diffusers',
          tags: ['diffusers', 'license:apache-2.0'],
          siblings: [
            { rfilename: 'model_index.json', size: 400 },
            { rfilename: 'transformer/model.safetensors', lfs: { size: 10 * 1024 ** 3, sha256: 'a'.repeat(64) } },
          ],
        }));
        return;
      }
      if (req.url === `/org/flux-test/resolve/${SHA1}/model_index.json`) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ _class_name: 'FluxPipeline', transformer: ['diffusers', 'FluxTransformer2DModel'], text_encoder: ['transformers', 'CLIPTextModel'], vae: ['diffusers', 'AutoencoderKL'] }));
        return;
      }
      if (req.url === '/api/models/org/evil-redirect?blobs=true') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'org/evil-redirect', sha: SHA1, gated: false, siblings: [{ rfilename: 'config.json', size: 100 }] }));
        return;
      }
      if (req.url === `/org/evil-redirect/resolve/${SHA1}/config.json`) {
        res.writeHead(302, { location: 'https://example.com/steal' });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const cache = new HfRevisionCache({ dataDir: makeDataDir() });
    const first = await hfInspectRepo('org/flux-test', { hubBase: base, cache });
    expect(first.fromCache).toBe(false);
    expect(first.rateLimit).toMatchObject({ remaining: 490, limit: 500, resetSeconds: 295 });
    expect(first.inspection.modelIndex?._class_name).toBe('FluxPipeline');
    expect(first.inspection.modelIndex?.components).toEqual(expect.arrayContaining(['transformer', 'text_encoder', 'vae']));
    const assessed = analyzeHuggingFaceRepo(first.inspection, null);
    expect(assessed.role).toBe('image-gen');
    expect(assessed.runtimeSupport.dependencies.some((d) => d.kind === 'vae')).toBe(true);

    // Second call hits cache on same sha without re-fetching model_index.json
    const callsBefore = requested.length;
    const second = await hfInspectRepo('org/flux-test', { hubBase: base, cache });
    expect(second.fromCache).toBe(true);
    expect(requested.length).toBe(callsBefore + 1); // Only the /api/models check for current sha, zero file fetches

    // Disallowed redirect during config.json read is refused safely as a fetch note (never follows to example.com)
    const evil = await hfInspectRepo('org/evil-redirect', { hubBase: base });
    expect(evil.inspection.transformersConfig).toBeNull();
    expect(evil.fetchNotes.some((n) => /disallowed destination/i.test(n))).toBe(true);
  });

  it('handles HTTP 429 rate limits (bounded retry and refusal), 404, and malformed config.json cleanly', async () => {
    let attempts = 0;
    const sleeps: number[] = [];
    const base = await startStandin((req, res) => {
      if (req.url === '/api/models/org/retry-ok?blobs=true') {
        attempts += 1;
        if (attempts === 1) {
          res.writeHead(429, { 'retry-after': '1' });
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'org/retry-ok', sha: SHA1, gated: false, siblings: [{ rfilename: 'config.json', size: 20 }] }));
        return;
      }
      if (req.url === `/org/retry-ok/resolve/${SHA1}/config.json`) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{ broken json');
        return;
      }
      if (req.url === '/api/models/org/rate-blocked?blobs=true') {
        res.writeHead(429, { 'retry-after': '120' });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const ok = await hfInspectRepo('org/retry-ok', { hubBase: base, sleep: async (ms) => { sleeps.push(ms); }, maxRetries: 1, maxRetryWaitMs: 5000 });
    expect(attempts).toBe(2);
    expect(sleeps).toEqual([1000]);
    expect(ok.inspection.transformersConfig).toBeNull();
    expect(ok.fetchNotes.some((n) => /not valid JSON/i.test(n))).toBe(true);

    await expect(hfInspectRepo('org/rate-blocked', { hubBase: base, maxRetries: 1, maxRetryWaitMs: 5000 })).rejects.toThrow(/429/);
    await expect(hfInspectRepo('org/does-not-exist', { hubBase: base })).rejects.toThrow(/no repository|not found/i);

    const parsed = parseRateLimitHeaders(new Headers({ ratelimit: '"api";r=12;t=45', 'ratelimit-policy': '"api";q=500;w=300' }));
    expect(parsed).toMatchObject({ remaining: 12, limit: 500, resetSeconds: 45 });
  });

  it('extracts nested llm_config (InternVL style) and falls back to Mistral params.json when config.json is absent', async () => {
    const base = await startStandin((req, res) => {
      if (req.url === '/api/models/org/internvl-test?blobs=true') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'org/internvl-test', sha: SHA1, gated: false, pipeline_tag: 'image-text-to-text', siblings: [{ rfilename: 'config.json', size: 200 }, { rfilename: 'model.safetensors', lfs: { size: 4 * 1024 ** 3 } }] }));
        return;
      }
      if (req.url === `/org/internvl-test/resolve/${SHA1}/config.json`) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ model_type: 'internvl_chat', vision_config: { hidden_size: 1024 }, llm_config: { model_type: 'qwen2', hidden_size: 3584, num_hidden_layers: 28, num_attention_heads: 28, num_key_value_heads: 4, max_position_embeddings: 32768 } }));
        return;
      }
      if (req.url === '/api/models/org/mistral-params?blobs=true') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'org/mistral-params', sha: SHA2, gated: false, pipeline_tag: 'text-generation', siblings: [{ rfilename: 'params.json', size: 120 }, { rfilename: 'consolidated.safetensors', lfs: { size: 14 * 1024 ** 3 } }] }));
        return;
      }
      if (req.url === `/org/mistral-params/resolve/${SHA2}/params.json`) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ dim: 4096, n_layers: 32, n_heads: 32, n_kv_heads: 8, head_dim: 128 }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const ivl = await hfInspectRepo('org/internvl-test', { hubBase: base });
    expect(ivl.inspection.transformersConfig?.text_config?.num_hidden_layers).toBe(28);
    expect(ivl.inspection.transformersConfig?.text_config?.num_key_value_heads).toBe(4);

    const mp = await hfInspectRepo('org/mistral-params', { hubBase: base });
    expect(mp.metadataSources).toContain('hf-file:params.json');
    expect(mp.inspection.transformersConfig?.hidden_size).toBe(4096);
    expect(mp.inspection.transformersConfig?.num_hidden_layers).toBe(32);
    expect(mp.inspection.transformersConfig?.num_key_value_heads).toBe(8);
  });

  it('extracts heterogeneous global/sliding KV fields (num_global_key_value_heads, global_head_dim, attention_k_eq_v, num_kv_shared_layers)', async () => {
    const base = await startStandin((req, res) => {
      if (req.url === '/api/models/org/gemma4-test?blobs=true') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'org/gemma4-test', sha: SHA1, gated: false, pipeline_tag: 'image-text-to-text', siblings: [{ rfilename: 'config.json', size: 400 }, { rfilename: 'model.safetensors', lfs: { size: 10 * 1024 ** 3 } }] }));
        return;
      }
      if (req.url === `/org/gemma4-test/resolve/${SHA1}/config.json`) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          model_type: 'gemma4',
          vision_config: { hidden_size: 768 },
          text_config: {
            model_type: 'gemma4_text',
            hidden_size: 2816,
            num_hidden_layers: 30,
            num_attention_heads: 16,
            num_key_value_heads: 8,
            num_global_key_value_heads: 2,
            head_dim: 256,
            global_head_dim: 512,
            attention_k_eq_v: true,
            num_kv_shared_layers: 6,
            sliding_window: 1024,
            max_position_embeddings: 262144,
          },
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const g4 = await hfInspectRepo('org/gemma4-test', { hubBase: base });
    expect(g4.inspection.transformersConfig?.text_config).toMatchObject({
      num_key_value_heads: 8,
      num_global_key_value_heads: 2,
      head_dim: 256,
      global_head_dim: 512,
      attention_k_eq_v: true,
      num_kv_shared_layers: 6,
    });
  });

  it('N2: reads the listing body once under the 8 MiB cap without res.clone() and still parses extra fields', async () => {
    let cloneCalled = false;
    const singleReadFetch = async (): Promise<Response> => {
      const res = new Response(JSON.stringify({
        id: 'org/single-read',
        sha: SHA1,
        gated: false,
        pipeline_tag: 'text-generation',
        library_name: 'transformers',
        tags: ['transformers', 'license:mit'],
        cardData: { base_model: 'org/Base-14B' },
        safetensors: { total: 14_000_000_000 },
        siblings: [{ rfilename: 'model.safetensors', lfs: { size: 14 * 1024 ** 3 } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
      Object.defineProperty(res, 'clone', { value: () => { cloneCalled = true; throw new Error('res.clone must not be called'); } });
      return res;
    };
    const r = await hfInspectRepo('org/single-read', { fetch: singleReadFetch, skipGgufHeader: true });
    expect(cloneCalled).toBe(false);
    expect(r.inspection.pipelineTag).toBe('text-generation');
    expect(r.inspection.libraryName).toBe('transformers');
    expect(r.inspection.baseModel).toBe('org/Base-14B');
    expect(r.inspection.safetensors?.total).toBe(14_000_000_000);

    // Oversized chunked listing (>8 MiB) must be refused with TOO_LARGE without calling res.clone()
    const oversizedFetch = async (): Promise<Response> => {
      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          const mb = new Uint8Array(1024 * 1024);
          for (let i = 0; i < 9; i++) ctrl.enqueue(mb);
          ctrl.close();
        },
      });
      const res = new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
      Object.defineProperty(res, 'clone', { value: () => { cloneCalled = true; throw new Error('res.clone must not be called'); } });
      return res;
    };
    await expect(hfInspectRepo('org/too-big', { fetch: oversizedFetch })).rejects.toMatchObject({ code: 'TOO_LARGE' });
    expect(cloneCalled).toBe(false);
  });
});
