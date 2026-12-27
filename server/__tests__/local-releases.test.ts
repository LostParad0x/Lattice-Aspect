import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { assetsFor, listReleases, releaseFiles, releaseFor, releaseFrom, releasesFrom } from '../local/releases.js';
import type { CatalogEngine } from '../../shared/local-catalog.js';

/**
 * A publisher's releases on GitHub (cockpit plan C4, 2026-11-22): the client against a stand-in HTTP server on 127.0.0.1
 * that this test starts and closes. Nothing reaches the network. Every request the stand-in receives is kept, so the test
 * can say what was sent: never an Authorization header, a cookie or anything personal. The list's shape follows what GitHub
 * answered for ggml-org/llama.cpp on 2026-11-22: builds tagged b<number>, each a prerelease, beside a "latest" v1.0.0 that
 * holds one text file.
 */

const servers: http.Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise<void>(r => s.close(() => r())); }
});

const REPO = 'ggml-org/llama.cpp', DL = 'https://github.com';
const SHA = 'a'.repeat(64), SHA2 = 'b'.repeat(64);
const asset = (tag: string, name: string, over: Record<string, unknown> = {}) => ({ name, size: 38_877_458, digest: `sha256:${SHA}`, browser_download_url: `${DL}/${REPO}/releases/download/${tag}/${name}`, content_type: 'application/zip', ...over });
const vulkan = (tag: string) => `llama-${tag}-bin-win-vulkan-x64.zip`, cuda = (tag: string) => `llama-${tag}-bin-win-cuda-13.5-x64.zip`, CUDART = 'cudart-llama-bin-win-cuda-13.5-x64.zip';
const build = (tag: string, published: string, over: Record<string, unknown> = {}) => ({ tag_name: tag, name: tag, published_at: published, draft: false, prerelease: true, assets: [asset(tag, vulkan(tag)), asset(tag, cuda(tag)), asset(tag, CUDART, { digest: `sha256:${SHA2.toUpperCase()}`, size: 400_000_000 })], ...over });
const LATEST = { tag_name: 'v1.0.0', name: 'v1.0.0', published_at: '2026-11-22T09:00:00Z', draft: false, prerelease: false, assets: [asset('v1.0.0', 'nightly-tag.txt', { size: 6, content_type: 'text/plain' })] };
const GOOD = [LATEST, build('b12628', '2026-11-22T06:53:00Z'), build('b12627', '2026-11-22T02:10:00Z')];
const ENGINE = (assetName: string, extra?: string[]): Pick<CatalogEngine, 'native' | 'name'> => ({ name: 'llama.cpp server', native: { route: 'vulkan', binary: 'llama-server.exe', source: { kind: 'github-release', repo: REPO, asset: assetName, ...(extra ? { extraAssets: extra } : {}) } } });
const VULKAN_ENGINE = ENGINE('llama-{tag}-bin-win-vulkan-x64.zip');

interface Seen { url: string; headers: http.IncomingHttpHeaders }
type Answer = (req: http.IncomingMessage, res: http.ServerResponse) => void;
async function standin(answer: Answer): Promise<{ base: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => { seen.push({ url: req.url ?? '', headers: req.headers }); answer(req, res); });
  servers.push(server);
  const port = await new Promise<number>(r => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)));
  return { base: `http://127.0.0.1:${port}`, seen };
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Answer => (_q, res) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body)); };

describe('One release read by its tag, for files a publisher replaces under a tag it keeps (2026-12-25)', () => {
  const R = 'k2-fsa/sherpa-onnx', TAG = 'asr-models';
  const file = (name: string, over: Record<string, unknown> = {}) => ({ name, size: 100, digest: `sha256:${SHA}`, browser_download_url: `${DL}/${R}/releases/download/${TAG}/${name}`, ...over });
  const rel = (assets: unknown[], over: Record<string, unknown> = {}) => ({ tag_name: TAG, published_at: '2023-11-21T09:42:36Z', draft: false, prerelease: false, assets, ...over });
  const many = Array.from({ length: 571 }, (_, i) => file(`other-${i}.tar.bz2`));

  it('gives the named files with the size and SHA-256 listed now, wherever they stand among more than 500', async () => {
    const s = await standin(json(rel([...many, file('parakeet.tar.bz2', { size: 482_423_982, digest: `sha256:${SHA2}` })])));
    expect(await releaseFiles(R, TAG, ['parakeet.tar.bz2'], { apiBase: s.base })).toEqual([{ name: 'parakeet.tar.bz2', bytes: 482_423_982, sha256: SHA2, url: `${DL}/${R}/releases/download/${TAG}/parakeet.tar.bz2` }]);
    expect(s.seen.map((x) => x.url)).toEqual([`/repos/${R}/releases/tags/${TAG}`]);
    expect([s.seen[0]!.headers.authorization, s.seen[0]!.headers.cookie]).toEqual([undefined, undefined]);
  });

  it('says what is wrong: a file gone, one with no digest, another address, another release, no such release, a bad tag', async () => {
    const ask = async (body: unknown, status = 200, tag = TAG) => releaseFiles(R, tag, ['a.zip'], { apiBase: (await standin(json(body, status))).base }).then(() => 'read', (e: Error & { code?: string }) => `${e.code}: ${e.message}`);
    expect(await ask(rel(many))).toBe('NOT_FOUND: The release asr-models of k2-fsa/sherpa-onnx no longer has a file named a.zip.');
    expect(await ask(rel([file('a.zip', { digest: null })]))).toMatch(/^CONFLICT: a\.zip in the release asr-models of k2-fsa\/sherpa-onnx cannot be used: the release gives no SHA-256/);
    expect(await ask(rel([file('a.zip', { browser_download_url: 'https://elsewhere.example/a.zip' })]))).toMatch(/^UNAVAILABLE: .*a download address that is not/);
    expect(await ask(rel([file('a.zip')], { tag_name: 'tts-models' }))).toMatch(/is not the release asr-models/);
    expect(await ask({}, 404)).toBe('NOT_FOUND: GitHub has no release asr-models of k2-fsa/sherpa-onnx.');
    expect(await ask(rel([]), 200, '../x')).toMatch(/^BAD_REQUEST/);
  });
});

describe('The ten newest releases on GitHub, and the build chosen from them', () => {
  it('reads the list with one GET, checks each release, and chooses the newest build that holds the engine\'s files over a newer "latest" that holds none', async () => {
    const s = await standin(json(GOOD));
    const list = await listReleases(REPO, { apiBase: s.base });
    expect(s.seen.map(x => x.url)).toEqual([`/repos/${REPO}/releases?per_page=10`]);
    expect(list).toMatchObject({ repo: REPO, skipped: [], truncated: false });
    expect(list.releases.map(r => [r.tag, r.prerelease])).toEqual([['v1.0.0', false], ['b12628', true], ['b12627', true]]);
    const chosen = releaseFor(VULKAN_ENGINE, list);
    expect(chosen).toEqual({ release: expect.objectContaining({ tag: 'b12628', prerelease: true, publishedAt: '2026-11-22T06:53:00Z' }), assets: [{ name: vulkan('b12628'), bytes: 38_877_458, sha256: SHA, url: `${DL}/${REPO}/releases/download/b12628/${vulkan('b12628')}` }] });
    // the CUDA build with its runtime beside it, {tag} replaced with the chosen release's own tag
    expect(releaseFor(ENGINE('llama-{tag}-bin-win-cuda-13.5-x64.zip', [CUDART]), list)).toMatchObject({ release: { tag: 'b12628' }, assets: [{ name: cuda('b12628') }, { name: CUDART, sha256: SHA2, bytes: 400_000_000 }] });
    // an engine whose files are the "latest" one's is given that one: the file names pick the stream
    expect(releaseFor(ENGINE('nightly-tag.txt'), list)).toMatchObject({ release: { tag: 'v1.0.0', prerelease: false } });
  });

  it('chooses by publication date, not by the order GitHub lists them in', () => {
    const list = releasesFrom([build('b12627', '2026-11-22T02:10:00Z'), build('b12628', '2026-11-22T06:53:00Z')], REPO);
    expect(releaseFor(VULKAN_ENGINE, list)).toMatchObject({ release: { tag: 'b12628' } });
  });

  it('sends nothing but the plain headers: the Accept GitHub documents and a User-Agent with no personal detail', async () => {
    const s = await standin(json(GOOD));
    await listReleases(REPO, { apiBase: s.base });
    const h = s.seen[0]!.headers;
    expect(h.authorization).toBeUndefined();
    expect(h.cookie).toBeUndefined();
    expect(h.accept).toBe('application/vnd.github+json');
    expect(h['user-agent']).toBe('AgenticOS-engine-installer');
    const known = new Set(['host', 'connection', 'accept', 'user-agent', 'accept-language', 'sec-fetch-mode', 'accept-encoding']);
    expect(Object.keys(h).filter(k => !known.has(k))).toEqual([]);
  });

  it('skips drafts, and a release with a bad tag or a bad download address whole, keeping why, while a good one is used', async () => {
    const tampered = build('b12630', '2026-11-22T12:00:00Z', { assets: [asset('b12630', vulkan('b12630')), asset('b12630', 'other.txt', { browser_download_url: `https://evil.example/${REPO}/releases/download/b12630/other.txt` })] });
    const draft = build('b12631', '2026-11-22T13:00:00Z', { draft: true });
    const badTag = build('b12629', '2026-11-22T11:00:00Z', { tag_name: '../b12629' });
    const s = await standin(json([draft, tampered, badTag, ...GOOD]));
    const list = await listReleases(REPO, { apiBase: s.base });
    expect(list.releases.map(r => r.tag)).toEqual(['v1.0.0', 'b12628', 'b12627']);
    expect(list.skipped).toEqual([
      { tag: 'b12631', why: 'it is a draft' },
      { tag: 'b12630', why: expect.stringMatching(/^The release b12630 gives other\.txt a download address that is not https:\/\/github\.com\/ggml-org\/llama\.cpp\/releases\/download\/b12630\/other\.txt, the one built from the repository, the tag and the name, so none of it is used\.$/) },
      { tag: null, why: expect.stringMatching(/tag is not one Lattice Aspect takes/) },
    ]);
    expect(releaseFor(VULKAN_ENGINE, list)).toMatchObject({ release: { tag: 'b12628' } });
  });

  it('a needed file without a digest or a size is not used: an older build that has them is chosen; one with another name is never used', () => {
    const noDigest = build('b12629', '2026-11-22T11:00:00Z', { assets: [asset('b12629', vulkan('b12629'), { digest: null })] });
    const list = releasesFrom([noDigest, ...GOOD], REPO);
    expect(list.releases[0]!.assets[0]).toMatchObject({ url: null, problem: 'the release gives no SHA-256 digest for it, so it cannot be verified' });
    expect(releaseFor(VULKAN_ENGINE, list)).toMatchObject({ release: { tag: 'b12628' } });
    expect(assetsFor(VULKAN_ENGINE, list.releases[0]!)).toEqual({ problem: `${vulkan('b12629')} in the release b12629 cannot be used: the release gives no SHA-256 digest for it, so it cannot be verified.` });
    const noSize = releaseFrom(build('b1', '2026-11-22T00:00:00Z', { assets: [asset('b1', vulkan('b1'), { size: 0 }), asset('b1', 'md5.txt', { digest: 'md5:abc' })] }), REPO);
    expect(noSize.assets.map(a => a.problem)).toEqual(['the release gives no size for it', 'the release gives no SHA-256 digest for it, so it cannot be verified']);
    expect(releaseFrom(build('b1', '2026-11-22T00:00:00Z', { assets: [asset('b1', '../evil.zip')] }), REPO).assets[0]).toMatchObject({ url: null, problem: 'its name has characters Lattice Aspect does not take' });
    // a name Windows treats specially is never used, whatever its digest and address (review of C4)
    const con = releaseFrom(build('b1', '2026-11-22T00:00:00Z', { assets: [asset('b1', 'CON.zip'), asset('b1', 'nul.txt')] }), REPO);
    expect(con.assets.map(a => [a.url, a.problem])).toEqual([[null, 'its name is one Windows treats specially (a name Windows keeps for a device (CON.zip))'], [null, 'its name is one Windows treats specially (a name Windows keeps for a device (nul.txt))']]);
    expect(releaseFor(ENGINE('CON.zip'), releasesFrom([build('b1', '2026-11-22T00:00:00Z', { assets: [asset('b1', 'CON.zip')] })], REPO))).toMatchObject({ problem: expect.stringMatching(/None of the 1 newest releases/) });
  });

  it('none holds the files: says so with the newest release\'s tag and the first files it holds, and what was skipped', () => {
    const list = releasesFrom([LATEST, build('b12628', '2026-11-22T06:53:00Z', { draft: true })], REPO);
    expect(releaseFor(ENGINE('llama-{tag}-bin-win-rocm-10.0-x64.zip'), list)).toEqual({ problem: 'None of the 2 newest releases of ggml-org/llama.cpp holds llama-<tag>-bin-win-rocm-10.0-x64.zip, each with its SHA-256. The newest, v1.0.0, holds nightly-tag.txt. Skipped as unusable: b12628 (it is a draft).' });
    const many = releasesFrom([build('b9', '2026-11-22T00:00:00Z', { assets: Array.from({ length: 11 }, (_, i) => asset('b9', `f${i}.zip`)) })], REPO);
    expect(releaseFor(ENGINE('x-{tag}.zip'), many)).toMatchObject({ problem: expect.stringMatching(/The newest, b9, holds f0\.zip, .*f7\.zip and 3 more\.$/) });
    expect(releaseFor(ENGINE('x.zip'), releasesFrom([{ ...LATEST, assets: [] }], REPO))).toMatchObject({ problem: expect.stringMatching(/The newest, v1\.0\.0, lists no files\.$/) });
    expect(releaseFor(ENGINE('x.zip'), releasesFrom([], REPO))).toEqual({ problem: 'GitHub lists no release of ggml-org/llama.cpp that Lattice Aspect can use.' });
  });

  it('reads at most ten releases: an eleventh that holds the files is not chosen', async () => {
    const twelve = [...Array.from({ length: 10 }, (_, i) => ({ ...LATEST, tag_name: `v1.0.${i}`, published_at: `2026-11-22T0${Math.min(i, 9)}:30:00Z`, assets: [asset(`v1.0.${i}`, 'nightly-tag.txt', { size: 6 })] })), build('b12628', '2026-11-22T10:53:00Z'), build('b12627', '2026-11-22T10:10:00Z')];
    const s = await standin(json(twelve));
    const list = await listReleases(REPO, { apiBase: s.base });
    expect(s.seen[0]!.url).toBe(`/repos/${REPO}/releases?per_page=10`);
    expect(list.releases).toHaveLength(10);
    expect(list.truncated).toBe(true);
    expect(releaseFor(VULKAN_ENGINE, list)).toMatchObject({ problem: expect.stringMatching(/^None of the 10 newest releases of ggml-org\/llama\.cpp holds llama-<tag>-bin-win-vulkan-x64\.zip/) });
  });

  it('says a missing repository, GitHub\'s rate limit and a refusal in plain words', async () => {
    const missing = await standin(json({ message: 'Not Found' }, 404));
    await expect(listReleases(REPO, { apiBase: missing.base })).rejects.toMatchObject({ code: 'NOT_FOUND', message: `GitHub has no repository ${REPO}, or it is private.` });
    const now = Date.now();
    const limited = await standin(json({ message: 'API rate limit exceeded' }, 403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(now / 1000) + 12 * 60) }));
    await expect(listReleases(REPO, { apiBase: limited.base, now: () => now })).rejects.toMatchObject({ code: 'RATE_LIMITED', message: expect.stringMatching(/limit on requests without a sign-in is used up for now \(it allows 60 an hour from one address\)\. Try again in about 1[23] minutes\./) });
    const secondary = await standin(json({ message: 'slow down' }, 429, { 'retry-after': '60' }));
    await expect(listReleases(REPO, { apiBase: secondary.base })).rejects.toMatchObject({ code: 'RATE_LIMITED', message: expect.stringMatching(/Try again in about 1 minute\./) });
    const refused = await standin(json({ message: 'Forbidden' }, 403));
    await expect(listReleases(REPO, { apiBase: refused.base })).rejects.toMatchObject({ code: 'PROVIDER_REFUSED', message: expect.stringMatching(/refused the request \(403\)/) });
    const down = await standin(json({}, 503));
    await expect(listReleases(REPO, { apiBase: down.base })).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/answered 503/) });
  });

  it('refuses garbage, an answer that is not a list, and one larger than 8 MiB; a release of a wrong shape is skipped', async () => {
    const garbage = await standin((_q, res) => { res.writeHead(200, { 'content-type': 'application/json' }).end('<html>not json'); });
    await expect(listReleases(REPO, { apiBase: garbage.base })).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/not JSON/) });
    const one = await standin(json(LATEST));
    await expect(listReleases(REPO, { apiBase: one.base })).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/not a list of releases/) });
    const shapes = releasesFrom([{ ...LATEST, published_at: 'yesterday' }, { tag_name: 'b2', published_at: LATEST.published_at }, 'x', ...GOOD], REPO);
    expect(shapes.skipped.map(x => x.why)).toEqual([expect.stringMatching(/no publication date/), expect.stringMatching(/no list of files/), expect.stringMatching(/not an object/)]);
    expect(releaseFor(VULKAN_ENGINE, shapes)).toMatchObject({ release: { tag: 'b12628' } });
    const big = await standin((_q, res) => { res.writeHead(200, { 'content-type': 'application/json' }); const chunk = Buffer.alloc(1024 * 1024, 32); let n = 0; const more = () => { while (n < 10) { n += 1; if (!res.write(chunk)) { res.once('drain', more); return; } } res.end(); }; more(); });
    await expect(listReleases(REPO, { apiBase: big.base })).rejects.toMatchObject({ code: 'TOO_LARGE', message: expect.stringMatching(/larger than 8 MiB/) });
    const said = await standin((_q, res) => { res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(9 * 1024 * 1024) }); res.end(); });
    await expect(listReleases(REPO, { apiBase: said.base })).rejects.toMatchObject({ code: 'TOO_LARGE' });
  });

  it('gives up on a slow answer at its limit, and on a cancel', async () => {
    const slow = await standin((_q, res) => { setTimeout(() => { if (!res.destroyed) json(GOOD)(_q, res); }, 2_000); });
    const started = Date.now();
    await expect(listReleases(REPO, { apiBase: slow.base, timeoutMs: 300 })).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/did not answer within/) });
    expect(Date.now() - started).toBeLessThan(1_800);
    const trickle = await standin((_q, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.write('[{"tag_name":'); });
    await expect(listReleases(REPO, { apiBase: trickle.base, timeoutMs: 300 })).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/did not finish its answer/) });
    const cancel = new AbortController();
    setTimeout(() => cancel.abort(), 100);
    await expect(listReleases(REPO, { apiBase: slow.base, signal: cancel.signal })).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/^Cancelled/) });
  });

  it('follows no redirect', async () => {
    const away = await standin((_q, res) => { res.writeHead(301, { location: 'http://127.0.0.1:9/elsewhere' }).end(); });
    await expect(listReleases(REPO, { apiBase: away.base })).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/sent the request elsewhere \(301\).*follows no redirect/) });
    expect(away.seen).toHaveLength(1);
  });

  it('keeps the host fixed: a repository that would change the address is refused before anything is asked', async () => {
    const s = await standin(json(GOOD));
    for (const repo of ['ggml-org/llama.cpp/../../x', 'evil.example/x?y', 'a:b/x', 'a/b#c', '//evil.example/a', 'a', 42]) await expect(listReleases(repo, { apiBase: s.base })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(s.seen).toHaveLength(0);
  });
});
