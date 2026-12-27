import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { HUB_FILE_HOSTS, fetchHubFile, hubFiles, hubHeader, listingFrom, type HubResponseMeta } from '../local/hub.js';

/**
 * Hugging Face as a model source (cockpit plan C3, 2026-11-22): the file-list client against a stand-in HTTP server on
 * 127.0.0.1 that this test starts and closes. Nothing reaches the network. Every request the stand-in receives is kept, so
 * the test can say what was sent: never an Authorization header, a cookie or anything personal.
 */

const servers: http.Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise<void>(r => s.close(() => r())); }
});

const SHA = 'f'.repeat(40), FILE_SHA = 'a'.repeat(64);
const GOOD = { id: 'someone/model-GGUF', sha: SHA, gated: false, tags: ['gguf', 'license:apache-2.0'], siblings: [{ rfilename: 'README.md', size: 1200 }, { rfilename: 'model-Q4_K_M.gguf', size: 4_000_000, lfs: { sha256: FILE_SHA.toUpperCase(), size: 4_000_000 } }, { rfilename: 'Q8_0/model-Q8_0-00001-of-00002.gguf', size: 9, lfs: { sha256: 'b'.repeat(64), size: 9 } }] };
interface Seen { url: string; headers: http.IncomingHttpHeaders }
type Answer = (req: http.IncomingMessage, res: http.ServerResponse) => void;

async function standin(answer: Answer): Promise<{ base: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => { seen.push({ url: req.url ?? '', headers: req.headers }); answer(req, res); });
  servers.push(server);
  const port = await new Promise<number>(r => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)));
  return { base: `http://127.0.0.1:${port}`, seen };
}
const json = (body: unknown, status = 200): Answer => (_q, res) => { res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body)); };

describe('The Hugging Face file list', () => {
  it('reads a good answer field by field: the pinned commit, gated, the licence and each file with its size and SHA-256', async () => {
    const s = await standin(json(GOOD));
    const l = await hubFiles('someone/model-GGUF', undefined, { hubBase: s.base });
    expect(s.seen.map(x => x.url)).toEqual(['/api/models/someone/model-GGUF?blobs=true']);
    expect(l).toEqual({ repo: 'someone/model-GGUF', revision: 'main', sha: SHA, gated: false, licence: 'apache-2.0', truncated: false, skipped: 0, files: [
      { path: 'README.md', bytes: 1200, sha256: null }, { path: 'model-Q4_K_M.gguf', bytes: 4_000_000, sha256: FILE_SHA }, { path: 'Q8_0/model-Q8_0-00001-of-00002.gguf', bytes: 9, sha256: 'b'.repeat(64) },
    ] });
  });

  it('asks a named revision at its own address, and takes the licence from cardData', async () => {
    const s = await standin(json({ ...GOOD, tags: [], cardData: { license: 'mit' } }));
    const l = await hubFiles('someone/model-GGUF', 'v1.2', { hubBase: s.base });
    expect(s.seen[0]!.url).toBe('/api/models/someone/model-GGUF/revision/v1.2?blobs=true');
    expect(l).toMatchObject({ revision: 'v1.2', licence: 'mit' });
  });

  it('sends no Authorization header, no cookie and nothing personal: a plain User-Agent and an Accept', async () => {
    const s = await standin(json(GOOD));
    await hubFiles('someone/model-GGUF', undefined, { hubBase: s.base });
    const h = s.seen[0]!.headers;
    expect(h.authorization).toBeUndefined();
    expect(h.cookie).toBeUndefined();
    expect(h['user-agent']).toBe('AgenticOS-model-manager');
    const known = new Set(['host', 'connection', 'accept', 'user-agent', 'accept-language', 'sec-fetch-mode', 'accept-encoding']);
    expect(Object.keys(h).filter(k => !known.has(k))).toEqual([]);
  });

  it('says a missing repository, a refused one and a gated one in plain words', async () => {
    const missing = await standin(json({ error: 'Repository not found' }, 404));
    await expect(hubFiles('someone/nope', undefined, { hubBase: missing.base })).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'No repository of that name, or it is private.' });
    const refused = await standin(json({ error: 'Invalid credentials' }, 401));
    await expect(hubFiles('someone/private', undefined, { hubBase: refused.base })).rejects.toMatchObject({ code: 'PROVIDER_REFUSED', message: expect.stringMatching(/private or gated.*public repositories only/) });
    const forbidden = await standin(json({}, 403));
    await expect(hubFiles('someone/private', undefined, { hubBase: forbidden.base })).rejects.toMatchObject({ code: 'PROVIDER_REFUSED' });
    const gated = await standin(json({ ...GOOD, gated: 'manual' }));
    expect(await hubFiles('someone/model-GGUF', undefined, { hubBase: gated.base })).toMatchObject({ gated: 'manual' });
    const broken = await standin(json({}, 503));
    await expect(hubFiles('someone/model-GGUF', undefined, { hubBase: broken.base })).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/answered 503/) });
  });

  it('refuses garbage, a wrong shape and an answer larger than 8 MiB, keeping nothing of it', async () => {
    const garbage = await standin((_q, res) => { res.writeHead(200, { 'content-type': 'application/json' }).end('<html>not json'); });
    await expect(hubFiles('someone/model-GGUF', undefined, { hubBase: garbage.base })).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/not JSON/) });
    const shape = await standin(json({ sha: 'nope', siblings: [] }));
    await expect(hubFiles('someone/model-GGUF', undefined, { hubBase: shape.base })).rejects.toMatchObject({ message: expect.stringMatching(/no 40-hex commit/) });
    const nolist = await standin(json({ sha: SHA }));
    await expect(hubFiles('someone/model-GGUF', undefined, { hubBase: nolist.base })).rejects.toMatchObject({ message: expect.stringMatching(/no siblings list/) });
    // chunked, so no content-length warns ahead: the cap is met while reading
    const big = await standin((_q, res) => { res.writeHead(200, { 'content-type': 'application/json' }); const chunk = Buffer.alloc(1024 * 1024, 32); let n = 0; const more = () => { while (n < 10) { n += 1; if (!res.write(chunk)) { res.once('drain', more); return; } } res.end(); }; more(); });
    await expect(hubFiles('someone/model-GGUF', undefined, { hubBase: big.base })).rejects.toMatchObject({ code: 'TOO_LARGE', message: expect.stringMatching(/larger than 8 MiB/) });
    const said = await standin((_q, res) => { res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(9 * 1024 * 1024) }); res.end(); });
    await expect(hubFiles('someone/model-GGUF', undefined, { hubBase: said.base })).rejects.toMatchObject({ code: 'TOO_LARGE' });
  });

  it('gives up on a slow answer at its limit', async () => {
    const slow = await standin((_q, res) => { setTimeout(() => { if (!res.destroyed) json(GOOD)(_q, res); }, 2_000); });
    const started = Date.now();
    await expect(hubFiles('someone/model-GGUF', undefined, { hubBase: slow.base, timeoutMs: 300 })).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/did not answer within/) });
    expect(Date.now() - started).toBeLessThan(1_800);
    const trickle = await standin((_q, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"sha":'); });
    await expect(hubFiles('someone/model-GGUF', undefined, { hubBase: trickle.base, timeoutMs: 300 })).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/did not finish its answer/) });
  });

  it('follows no redirect', async () => {
    const away = await standin((_q, res) => { res.writeHead(302, { location: 'http://127.0.0.1:9/elsewhere' }).end(); });
    await expect(hubFiles('someone/model-GGUF', undefined, { hubBase: away.base })).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/sent the request elsewhere \(302\).*follows no redirect/) });
    expect(away.seen).toHaveLength(1);
  });

  it('a repository renamed since: its list at a pinned commit is read under the new name, once, on the same site and at that commit only', async () => {
    const C = 'b'.repeat(40), D = 'c'.repeat(40), asked: string[] = [];
    let to = `/api/models/someone/new-name/revision/${C}`;
    const s = await standin((q, res) => {
      asked.push(q.url!);
      if (q.url!.includes('/new-name/') && !to.includes('/third/')) return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ sha: C, gated: false, siblings: [{ rfilename: 'a.safetensors', size: 5, lfs: { sha256: 'd'.repeat(64), size: 5 } }] }));
      res.writeHead(307, { location: to }).end();
    });
    expect((await hubFiles('someone/old-name', C, { hubBase: s.base })).files.map((f) => f.path)).toEqual(['a.safetensors']);
    expect(asked).toEqual([`/api/models/someone/old-name/revision/${C}?blobs=true`, `/api/models/someone/new-name/revision/${C}?blobs=true`]);
    for (const away of [`http://127.0.0.1:9/api/models/someone/new-name/revision/${C}`, `/api/models/someone/new-name/revision/${D}`, '/api/models/someone/new-name', '/login', `/api/models/someone/third/revision/${C}`]) {
      to = away;
      await expect(hubFiles('someone/old-name', C, { hubBase: s.base })).rejects.toThrow(/follows no redirect/);
    }
    // main is whatever that name is now, so it is never followed
    to = `/api/models/someone/new-name/revision/${C}`;
    await expect(hubFiles('someone/old-name', undefined, { hubBase: s.base })).rejects.toThrow(/follows no redirect/);
  });

  it('keeps the host fixed: a repository or revision that would change the address is refused before anything is asked', async () => {
    const s = await standin(json(GOOD));
    for (const repo of ['someone/model/../../evil', 'evil.example/x?y', 'a:b/x', 'a/b#c', 'a/b?x=1', '//evil.example/a', 'someone/model-GGUF/../x', ' ', 'a', 42]) await expect(hubFiles(repo, undefined, { hubBase: s.base })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    for (const rev of ['../../x', 'main/../x', 'a?b', 'a#b', 'a/b', '%2e%2e', 'x'.repeat(101)]) await expect(hubFiles('someone/model-GGUF', rev, { hubBase: s.base })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(s.seen).toHaveLength(0);
  });

  it('leaves out entries that are not files, counts them, and reads at most 2,000', () => {
    const l = listingFrom({ sha: SHA, siblings: [{ rfilename: 'ok.gguf', size: 5 }, { rfilename: 7 }, 'x', { rfilename: 'a\\b.gguf' }, { rfilename: 'neg.gguf', size: -1, lfs: { sha256: 'short' } }] }, 'o/n', 'main');
    expect(l).toMatchObject({ skipped: 3, files: [{ path: 'ok.gguf', bytes: 5, sha256: null }, { path: 'neg.gguf', bytes: null, sha256: null }], gated: false, licence: null });
    const many = listingFrom({ sha: SHA, gated: true, siblings: Array.from({ length: 2500 }, (_, i) => ({ rfilename: `f${i}.bin`, size: 1 })) }, 'o/n', 'main');
    expect(many).toMatchObject({ truncated: true, gated: 'yes' });
    expect(many.files).toHaveLength(2000);
  });

  it('keeps AbortSignal connected through stalled listing and file bodies, returns extra fields from one capped read, and exposes only status/headers to onMeta', async () => {
    // 1. Stalled listing body after 200 headers cancels immediately when caller AbortSignal fires
    const stalledStream = () => new ReadableStream<Uint8Array>({
      start(ctrl) { ctrl.enqueue(new TextEncoder().encode('{"sha":')); },
    });
    const ctrl1 = new AbortController();
    setTimeout(() => ctrl1.abort(new Error('deadline')), 60);
    const t0 = Date.now();
    await expect(hubFiles('someone/stalled', undefined, {
      signal: ctrl1.signal,
      timeoutMs: 10_000,
      fetch: async () => new Response(stalledStream(), { status: 200, headers: { 'content-type': 'application/json' } }),
    })).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/did not finish its answer/) });
    expect(Date.now() - t0).toBeLessThan(1_000);

    // 2. Stalled GGUF header / pinned file body cancels cleanly via caller AbortSignal
    const ctrl2 = new AbortController();
    setTimeout(() => ctrl2.abort(new Error('deadline')), 60);
    const t1 = Date.now();
    const hdr = await hubHeader('someone/stalled', SHA, 'model.gguf', {
      signal: ctrl2.signal,
      timeoutMs: 10_000,
      fetch: async () => new Response(stalledStream(), { status: 206 }),
    });
    expect(hdr.facts).toBeNull();
    expect(hdr.problem).toMatch(/did not finish its answer/i);
    expect(Date.now() - t1).toBeLessThan(1_000);

    // 3. Single capped read with includeExtra + safe onMeta (status + rate-limit strings only, no Response/body)
    const metas: HubResponseMeta[] = [];
    const s = await standin((_q, res) => {
      res.writeHead(200, { 'content-type': 'application/json', ratelimit: '"api";r=420;t=120', 'ratelimit-policy': '"api";q=500;w=300' });
      res.end(JSON.stringify({
        ...GOOD,
        pipeline_tag: 'text-generation',
        library_name: 'transformers',
        cardData: { base_model: 'org/Base-7B' },
        safetensors: { total: 7_000_000_000, parameters: { BF16: 7_000_000_000 } },
      }));
    });
    const withExtra = await hubFiles('someone/model-GGUF', undefined, { hubBase: s.base, includeExtra: true, onMeta: (m) => metas.push(m) });
    expect(s.seen).toHaveLength(1);
    expect(withExtra.extra).toEqual({
      pipelineTag: 'text-generation',
      libraryName: 'transformers',
      tags: ['gguf', 'license:apache-2.0'],
      baseModel: 'org/Base-7B',
      safetensors: { total: 7_000_000_000, parameters: { BF16: 7_000_000_000 } },
    });
    expect(metas).toEqual([{ status: 200, rateLimit: '"api";r=420;t=120', rateLimitPolicy: '"api";q=500;w=300', retryAfter: null }]);

    // 4. fetchHubFile enforces 2-redirect limit, host guard, and byte cap
    const fileSrv = await standin((req, res) => {
      if (req.url?.endsWith('/evil.json')) { res.writeHead(302, { location: 'https://example.com/steal' }).end(); return; }
      if (req.url?.endsWith('/big.json')) { res.writeHead(200, { 'content-type': 'application/json' }).end('x'.repeat(2048)); return; }
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    });
    const badRedir = await fetchHubFile('someone/repo', SHA, 'evil.json', { hubBase: fileSrv.base, maxBytes: 1024 });
    expect(badRedir.ok).toBe(false);
    const tooBig = await fetchHubFile('someone/repo', SHA, 'big.json', { hubBase: fileSrv.base, maxBytes: 1024 });
    expect(tooBig).toMatchObject({ ok: false, code: 'TOO_LARGE' });
    const okFile = await fetchHubFile('someone/repo', SHA, 'config.json', { hubBase: fileSrv.base, maxBytes: 1024 });
    expect(okFile.ok && okFile.data.toString('utf8')).toBe('{"ok":true}');

    // P1: file names with spaces and parentheses (allowed by setPathProblem) must be accepted by fetchHubFile & hubHeader
    const spacedPath = 'Sub Folder (v2)/My Model (Q4_K_M).gguf';
    const spacedSrv = await standin((req, res) => {
      if (req.url === `/someone/repo/resolve/${SHA}/Sub%20Folder%20(v2)/My%20Model%20(Q4_K_M).gguf`) {
        res.writeHead(206, { 'content-type': 'application/octet-stream' }).end(Buffer.from('not-a-real-gguf'));
        return;
      }
      res.writeHead(404).end();
    });
    const spacedRead = await fetchHubFile('someone/repo', SHA, spacedPath, { hubBase: spacedSrv.base, maxBytes: 1024, range: 'bytes=0-1023' });
    expect(spacedRead.ok).toBe(true);
    const spacedHdr = await hubHeader('someone/repo', SHA, spacedPath, { hubBase: spacedSrv.base });
    expect(spacedHdr.problem).not.toMatch(/not a valid path/i);

    // P2: fetchHubFile refuses maxBytes above the 8 MiB ceiling before any network request
    let ceilingCalls = 0;
    const tooLargeCap = await fetchHubFile('someone/repo', SHA, 'config.json', {
      maxBytes: 16 * 1024 * 1024,
      fetch: async () => { ceilingCalls += 1; return new Response('{}', { status: 200 }); },
    });
    expect(tooLargeCap).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(ceilingCalls).toBe(0);

    // Stage 1 security: fetchHubFile strips Authorization on cross-origin redirect to HF storage, keeps it stripped on bounce-back, and never leaks presigned query strings
    const seenCalls: Array<{ url: string; headers: Record<string, string> }> = [];
    const crossOriginOk = await fetchHubFile('someone/repo', SHA, 'config.json', {
      maxBytes: 1024,
      range: 'bytes=0-1023',
      authorization: 'Bearer hf_stage1_test_secret',
      fetch: async (u, init) => {
        const hdrs = Object.fromEntries(Object.entries((init?.headers as Record<string, string>) ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
        seenCalls.push({ url: u, headers: hdrs });
        if (seenCalls.length === 1) {
          return new Response(null, { status: 302, headers: { location: 'https://cas-bridge.xethub.hf.co/obj/123?X-Amz-Signature=presigned-secret-xyz' } });
        }
        if (seenCalls.length === 2) {
          return new Response(null, { status: 302, headers: { location: 'https://huggingface.co/someone/repo/resolve/' + SHA + '/config.json?from=bounce' } });
        }
        return new Response('{"ok":true}', { status: 206 });
      },
    });
    expect(crossOriginOk.ok).toBe(true);
    expect(seenCalls).toHaveLength(3);
    expect(seenCalls[0]!.headers.authorization).toBe('Bearer hf_stage1_test_secret');
    expect(seenCalls[0]!.headers.range).toBe('bytes=0-1023');
    expect(seenCalls[1]!.headers.authorization).toBeUndefined();
    expect(seenCalls[1]!.headers.range).toBe('bytes=0-1023');
    expect(seenCalls[2]!.headers.authorization).toBeUndefined();

    // Presigned query string never leaks in failure reason; invalid authorization rejected before network
    const presignedFail = await fetchHubFile('someone/repo', SHA, 'config.json', {
      maxBytes: 1024,
      fetch: async (u) => {
        if (u.startsWith('https://huggingface.co/')) return new Response(null, { status: 302, headers: { location: 'https://evil.example/steal?X-Amz-Signature=leaked-sig' } });
        return new Response('nope', { status: 500 });
      },
    });
    expect(presignedFail.ok).toBe(false);
    if (!presignedFail.ok) expect(presignedFail.reason).not.toContain('leaked-sig');

    let badAuthCalls = 0;
    const badAuth = await fetchHubFile('someone/repo', SHA, 'config.json', {
      maxBytes: 1024,
      authorization: 'Bearer bad\r\nX-Injected: 1',
      fetch: async () => { badAuthCalls += 1; return new Response('{}', { status: 200 }); },
    });
    expect(badAuth).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(badAuthCalls).toBe(0);
    expect(HUB_FILE_HOSTS).toEqual(['huggingface.co', '.huggingface.co', '.hf.co']);
  });
});
