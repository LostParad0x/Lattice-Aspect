import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { coded } from '../lib/http.js';
import { TransferBroken, TransferTimeout, TransferTooLarge, getFollowing, redactUrl, saveBody, stripSensitiveHeaders } from '../local/transfer.js';
import { ModelLibrary, type DriveSpace } from '../local/models.js';

/**
 * Large bodies over node:https (server/local/transfer.ts, 2026-11-22): the model manager's download asks and saves through
 * it, not through fetch. Every byte comes from a stand-in HTTP server on 127.0.0.1 that this test starts and closes, into a
 * temporary folder this test made; nothing reaches the network. (The stand-ins speak plain HTTP, so allowLoopbackHttp is on
 * wherever a request is meant to be made, as in the model manager's own tests.)
 */

const GIB = 1024 ** 3;
const dirs: string[] = [], servers: http.Server[] = [], libraries: ModelLibrary[] = [];
afterEach(async () => {
  for (const l of libraries.splice(0)) await l.shutdown().catch(() => undefined);
  for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise<void>(r => s.close(() => r())); }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch { /* left for the OS */ } }
});
const tmp = () => { const d = fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'xfer-')); dirs.push(d); return d; };
const BODY = Buffer.from(Array.from({ length: 400_000 }, (_, i) => (i * 13 + 7) & 0xff));
const SHA = createHash('sha256').update(BODY).digest('hex');

interface Route { redirect?: string; linkedSha?: string; slowMs?: number; stallAfter?: number; cutAt?: number; ignoreRange?: boolean; silent?: boolean }
async function standin(routes: Record<string, Route>): Promise<{ base: string; port: number; seen: Array<{ path: string; range?: string; headers: http.IncomingHttpHeaders }> }> {
  const seen: Array<{ path: string; range?: string; headers: http.IncomingHttpHeaders }> = [];
  const server = http.createServer((req, res) => {
    const p = req.url ?? '/', r = routes[p];
    seen.push({ path: p, ...(req.headers.range ? { range: req.headers.range } : {}), headers: req.headers });
    if (!r) { res.writeHead(404).end(); return; }
    if (r.silent) return; // never answers
    if (r.redirect) { res.writeHead(302, { location: r.redirect, ...(r.linkedSha ? { 'x-linked-etag': `"${r.linkedSha}"` } : {}) }).end(); return; }
    const m = r.ignoreRange ? null : /^bytes=(\d+)-$/.exec(req.headers.range ?? ''), start = m ? Number(m[1]) : 0, body = BODY.subarray(start);
    const headers = { etag: '"v1"', 'content-type': 'application/octet-stream', 'content-length': body.length };
    if (m) res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${BODY.length - 1}/${BODY.length}` }); else res.writeHead(200, headers);
    if (r.stallAfter !== undefined) { res.write(body.subarray(0, r.stallAfter)); return; } // then nothing more
    if (r.cutAt !== undefined) { res.write(body.subarray(0, r.cutAt), () => setTimeout(() => res.socket?.destroy(), 30)); return; }
    if (r.slowMs) {
      let i = 0;
      const step = () => { if (res.destroyed || res.writableEnded) return; if (i >= body.length) { res.end(); return; } res.write(body.subarray(i, i + 8192)); i += 8192; setTimeout(step, r.slowMs); };
      step();
      return;
    }
    res.end(body);
  });
  servers.push(server);
  const port = await new Promise<number>(r => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)));
  return { base: `http://127.0.0.1:${port}`, port, seen };
}
const loop = { allowLoopbackHttp: true } as const;

describe('Asking: redirects, refusals and the time limit for the answer', () => {
  it('follows a redirect to a host the check allows, sends the same headers each time, and shows each answer', async () => {
    const b = await standin({ '/file': {} });
    const a = await standin({ '/start': { redirect: `${b.base}/file`, linkedSha: SHA } });
    const answers: Array<[number, string | null]> = [];
    const got = await getFollowing(`${a.base}/start`, {
      ...loop, headers: { range: 'bytes=0-' }, onAnswer: (x) => answers.push([x.status, x.headers.get('x-linked-etag')]),
      checkRedirect: (next) => { if (new URL(next).origin !== b.base) throw coded(`refused: ${next}`, 'BAD_REQUEST'); },
    });
    expect(got).toMatchObject({ url: `${b.base}/file`, status: 206 });
    expect(answers).toEqual([[302, `"${SHA}"`], [206, null]]);
    expect([...a.seen, ...b.seen].map(s => s.range)).toEqual(['bytes=0-', 'bytes=0-']);
    const dir = tmp();
    expect(await saveBody(got, { file: path.join(dir, 'f'), append: false })).toBe(BODY.length);
    expect(fs.readFileSync(path.join(dir, 'f')).equals(BODY)).toBe(true);
  });

  it('refuses a redirect the check does not allow, and asks nothing there', async () => {
    const b = await standin({ '/file': {} });
    const a = await standin({ '/away': { redirect: `http://localhost:${b.port}/file` } });
    await expect(getFollowing(`${a.base}/away`, { ...loop, checkRedirect: (next) => { if (new URL(next).origin !== b.base) throw coded(`refused: ${next}`, 'BAD_REQUEST'); } }))
      .rejects.toMatchObject({ code: 'BAD_REQUEST', message: `refused: http://localhost:${b.port}/file` });
    expect(b.seen).toHaveLength(0);
  });

  it('stops after the most redirects allowed, and says so; a redirect without a Location is refused too', async () => {
    const a = await standin({ '/loop': { redirect: '/loop' } });
    await expect(getFollowing(`${a.base}/loop`, { ...loop, maxRedirects: 5 })).rejects.toMatchObject({ code: 'UNAVAILABLE', message: 'The server sent the download on more than 5 times. Nothing was downloaded.' });
    expect(a.seen).toHaveLength(6);
    const server = http.createServer((_req, res) => { res.writeHead(302).end(); });
    servers.push(server);
    const port = await new Promise<number>(r => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)));
    await expect(getFollowing(`http://127.0.0.1:${port}/x`, loop)).rejects.toMatchObject({ code: 'UNAVAILABLE', message: 'The server answered 302 without saying where to go. Nothing was downloaded.' });
  });

  it('asks only https (plain HTTP only to loopback, and only when allowed), never with a user name or password, before any connection', async () => {
    const a = await standin({ '/file': {} });
    await expect(getFollowing(`${a.base}/file`)).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringMatching(/Only https/) });
    await expect(getFollowing(`http://user:pw@127.0.0.1:${a.port}/file`, loop)).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringMatching(/user name or password/) });
    await expect(getFollowing('http://example.invalid/file', loop)).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringMatching(/Only https/) });
    await expect(getFollowing('ftp://127.0.0.1/file', loop)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(a.seen).toHaveLength(0);
  });

  it('ends with a headers time-out when no answer comes, and with TransferBroken (no code) when the connection is refused', async () => {
    const a = await standin({ '/silent': { silent: true } });
    const t0 = Date.now();
    const late = await getFollowing(`${a.base}/silent`, { ...loop, headersMs: 300 }).catch((e: unknown) => e);
    expect(late).toBeInstanceOf(TransferTimeout);
    expect(late).toMatchObject({ reason: 'headers' });
    expect(Date.now() - t0).toBeLessThan(5_000);
    // a port nobody listens on: the network's own words, no code (a caller reads a coded error as its own refusal)
    const closed = http.createServer();
    const port = await new Promise<number>(r => closed.listen(0, '127.0.0.1', () => r((closed.address() as AddressInfo).port)));
    await new Promise<void>(r => closed.close(() => r()));
    const refused = await getFollowing(`http://127.0.0.1:${port}/x`, loop).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(TransferBroken);
    expect((refused as { code?: string }).code).toBeUndefined();
    expect((refused as Error).message).toMatch(/ECONNREFUSED/);
  });

  it('strips Authorization, Cookie and Proxy-Authorization on cross-origin redirects (including bounce-back) while keeping Range and redacting presigned query strings', async () => {
    const storage = await standin({
      '/blob?X-Amz-Signature=super-secret-sig&X-Amz-Credential=abc': {},
    });
    const hub = await standin({
      '/start': { redirect: `${storage.base}/blob?X-Amz-Signature=super-secret-sig&X-Amz-Credential=abc` },
      '/same-origin': { redirect: '/final' },
      '/final': {},
    });
    // Wire bounce-back from storageBounce back to hubBounce's own origin: credentials must stay stripped after leaving startOrigin
    const bounceRoutes: Record<string, Route> = { '/bounce': { redirect: '' } };
    const storageBounce = await standin(bounceRoutes);
    const hubBounce = await standin({ '/hop1': { redirect: `${storageBounce.base}/bounce` }, '/returned': {} });
    bounceRoutes['/bounce']!.redirect = `${hubBounce.base}/returned`;

    const sensitiveHeaders = {
      Authorization: 'Bearer hf_test_secret_token',
      Cookie: 'session=secret-cookie',
      'Proxy-Authorization': 'Basic c2VjcmV0',
      Range: 'bytes=0-',
      'User-Agent': 'AgenticOS-model-manager',
    };

    // 1. Cross-origin redirect: hop 0 gets auth, hop 1 (storage) gets NO auth/cookie/proxy-auth, Range preserved, presigned query stripped from Answer.url
    const got = await getFollowing(`${hub.base}/start`, { ...loop, headers: sensitiveHeaders });
    expect(hub.seen[0]!.headers.authorization).toBe('Bearer hf_test_secret_token');
    expect(hub.seen[0]!.headers.cookie).toBe('session=secret-cookie');
    expect(storage.seen[0]!.headers.authorization).toBeUndefined();
    expect(storage.seen[0]!.headers.cookie).toBeUndefined();
    expect(storage.seen[0]!.headers['proxy-authorization']).toBeUndefined();
    expect(storage.seen[0]!.headers.range).toBe('bytes=0-');
    expect(got.url).toBe(`${storage.base}/blob`);
    expect(got.url).not.toContain('super-secret-sig');
    got.discard();

    // 2. Same-origin redirect keeps Authorization
    const same = await getFollowing(`${hub.base}/same-origin`, { ...loop, headers: sensitiveHeaders });
    expect(hub.seen.at(-1)!.path).toBe('/final');
    expect(hub.seen.at(-1)!.headers.authorization).toBe('Bearer hf_test_secret_token');
    same.discard();

    // 3. Bounce-back to startOrigin after visiting another origin keeps credentials permanently stripped
    const bounced = await getFollowing(`${hubBounce.base}/hop1`, { ...loop, headers: sensitiveHeaders });
    expect(hubBounce.seen[0]!.headers.authorization).toBe('Bearer hf_test_secret_token');
    expect(storageBounce.seen[0]!.headers.authorization).toBeUndefined();
    expect(hubBounce.seen[1]!.path).toBe('/returned');
    expect(hubBounce.seen[1]!.headers.authorization).toBeUndefined();
    expect(hubBounce.seen[1]!.headers.cookie).toBeUndefined();
    bounced.discard();

    // 4. Helpers redact presigned URLs in error text and filter headers case-insensitively
    expect(stripSensitiveHeaders(sensitiveHeaders)).toEqual({ Range: 'bytes=0-', 'User-Agent': 'AgenticOS-model-manager' });
    expect(redactUrl('https://cas-bridge.xethub.hf.co/blob?X-Amz-Signature=secret#frag')).toBe('https://cas-bridge.xethub.hf.co/blob');
    const brokenErr = new TransferBroken(new Error('socket hang up on https://cas-bridge.xethub.hf.co/blob?X-Amz-Signature=secret-123'));
    expect(brokenErr.message).toContain('https://cas-bridge.xethub.hf.co/blob');
    expect(brokenErr.message).not.toContain('secret-123');
  });
});

describe('Saving: idle, abort, resume, restart, limit and a cut', () => {
  it('no byte for the idle limit ends the save, keeping what came', async () => {
    const a = await standin({ '/stall': { stallAfter: 1000 } }), file = path.join(tmp(), 'part');
    const got = await getFollowing(`${a.base}/stall`, loop);
    const err = await saveBody(got, { file, append: false, idleMs: 400 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TransferTimeout);
    expect(err).toMatchObject({ reason: 'idle' });
    expect(fs.readFileSync(file).equals(BODY.subarray(0, 1000))).toBe(true);
  });

  it('an abort mid-body leaves a part that a Range request resumes, appending', async () => {
    const a = await standin({ '/slow': { slowMs: 15 } }), file = path.join(tmp(), 'part');
    const controller = new AbortController();
    let seenBytes = 0;
    const got = await getFollowing(`${a.base}/slow`, { ...loop, signal: controller.signal });
    const err = await saveBody(got, { file, append: false, signal: controller.signal, onData: (c) => { seenBytes += c.length; if (seenBytes > 50_000) controller.abort(new Error('cancel')); } }).catch((e: unknown) => e);
    expect((err as Error).name).toBe('AbortError');
    const kept = fs.statSync(file).size;
    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(BODY.length);
    expect(fs.readFileSync(file).equals(BODY.subarray(0, kept))).toBe(true);
    const rest = await getFollowing(`${a.base}/slow`, { ...loop, headers: { range: `bytes=${kept}-` } });
    expect(rest.status).toBe(206);
    expect(await saveBody(rest, { file, append: true })).toBe(BODY.length - kept);
    expect(fs.readFileSync(file).equals(BODY)).toBe(true);
  });

  it('a 200 answer to a Range request is written from the start, replacing the part', async () => {
    const a = await standin({ '/whole': { ignoreRange: true } }), file = path.join(tmp(), 'part');
    fs.writeFileSync(file, 'an older part of something');
    const got = await getFollowing(`${a.base}/whole`, { ...loop, headers: { range: 'bytes=26-' } });
    expect(got.status).toBe(200);
    await saveBody(got, { file, append: got.status !== 200 });
    expect(fs.readFileSync(file).equals(BODY)).toBe(true);
  });

  it('a chunk past the limit is never written', async () => {
    const a = await standin({ '/file': {} }), file = path.join(tmp(), 'part');
    const err = await saveBody(await getFollowing(`${a.base}/file`, loop), { file, append: false, limit: BODY.length - 10 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TransferTooLarge);
    expect(fs.statSync(file).size).toBeLessThanOrEqual(BODY.length - 10);
  });

  it('a cut connection is TransferBroken with no code, the bytes before it kept', async () => {
    const a = await standin({ '/cut': { cutAt: 100_000 } }), file = path.join(tmp(), 'part');
    const err = await saveBody(await getFollowing(`${a.base}/cut`, loop), { file, append: false }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TransferBroken);
    expect((err as { code?: string }).code).toBeUndefined();
    expect(fs.readFileSync(file).equals(BODY.subarray(0, fs.statSync(file).size))).toBe(true);
  });
});

describe('The model manager through it', () => {
  const DRIVE: DriveSpace = { freeBytes: 500 * GIB, totalBytes: 1000 * GIB };
  function setup(more: Partial<ConstructorParameters<typeof ModelLibrary>[0]> = {}) {
    const lib = new ModelLibrary({ dataDir: path.join(tmp(), 'data'), drive: async () => DRIVE, allowLoopbackHttp: true, ...more });
    libraries.push(lib);
    const folder = tmp();
    lib.addFolder(folder);
    return { lib, folder };
  }

  it('a stall and a silent server end with the words they always had, the part kept for a resume', async () => {
    const a = await standin({ '/stall.gguf': { stallAfter: 5000 }, '/silent.gguf': { silent: true } });
    const stalled = setup({ idleMs: 600 });
    await stalled.lib.startDownload({ url: `${a.base}/stall.gguf`, folder: stalled.folder });
    await stalled.lib.settled();
    expect(stalled.lib.download()).toMatchObject({ state: 'failed', detail: expect.stringMatching(/^No data arrived for 1 seconds\. The 5,000 bytes downloaded so far is kept as stall\.gguf\.part: start it again/) });
    expect(fs.readFileSync(path.join(stalled.folder, 'stall.gguf.part')).equals(BODY.subarray(0, 5000))).toBe(true);
    const silent = setup({ headersMs: 600 });
    await silent.lib.startDownload({ url: `${a.base}/silent.gguf`, folder: silent.folder });
    await silent.lib.settled();
    expect(silent.lib.download()).toMatchObject({ state: 'failed', detail: 'The server did not answer within 1 seconds. Nothing was kept.' });
  });

  it('a refused connection is a broken connection in its words, not an error of the route', async () => {
    const closed = http.createServer();
    const port = await new Promise<number>(r => closed.listen(0, '127.0.0.1', () => r((closed.address() as AddressInfo).port)));
    await new Promise<void>(r => closed.close(() => r()));
    const { lib, folder } = setup();
    await lib.startDownload({ url: `http://127.0.0.1:${port}/x.gguf`, folder });
    await lib.settled();
    expect(lib.download()).toMatchObject({ state: 'failed', detail: expect.stringMatching(/^The connection broke at 0 bytes \(connect ECONNREFUSED .*\)\. Nothing was kept\.$/) });
  });
});
