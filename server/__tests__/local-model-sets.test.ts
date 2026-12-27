import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { testApp, call, NO_PAGE_KEY } from './helpers.js';
import { ModelLibrary, type DriveSpace } from '../local/models.js';
import type { SetInput } from '../../shared/local-models.js';

/**
 * Sets from Hugging Face (cockpit plan C3, 2026-11-22). Every file is written under a temporary folder this test made, and
 * every byte comes from a stand-in HTTP server on 127.0.0.1 that this test starts and closes: it answers the Hub's file
 * list and its resolve addresses (with a redirect to a "storage" path, like the real one) with small fixture bodies.
 * Nothing reaches the network and no model server is started.
 */

const GIB = 1024 ** 3;
const REPO = 'someone/tiny-GGUF', REV = 'e'.repeat(40);
const dirs: string[] = [], servers: http.Server[] = [], libraries: ModelLibrary[] = [];
afterEach(async () => {
  for (const l of libraries.splice(0)) await l.shutdown().catch(() => undefined);
  for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise<void>(r => s.close(() => r())); }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch { /* left for the OS */ } }
});
const tmp = () => { const d = fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'mset-')); dirs.push(d); return d; };
const body = (seed: number, n = 60_000) => Buffer.from(Array.from({ length: n }, (_, i) => (i * seed + seed) & 0xff));
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

interface Blob { body: Buffer; offer?: boolean; slowMs?: number }
interface Seen { path: string; range?: string; auth?: string }
async function hub(blobs: Record<string, Blob>, listing: unknown = undefined): Promise<{ base: string; seen: Seen[]; asked: (p: string) => Seen[] }> {
  const seen: Seen[] = [];
  const serve = (b: Blob, req: http.IncomingMessage, res: http.ServerResponse) => {
    const m = /^bytes=(\d+)-$/.exec(req.headers.range ?? ''), start = m ? Number(m[1]) : 0, part = b.body.subarray(start);
    const headers: Record<string, string | number> = { etag: `"${sha(b.body).slice(0, 8)}"`, 'content-length': part.length, 'content-type': 'application/octet-stream' };
    if (m) res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${b.body.length - 1}/${b.body.length}` }); else res.writeHead(200, headers);
    if (!b.slowMs) { res.end(part); return; }
    let i = 0;
    const step = () => { if (res.destroyed || res.writableEnded) return; if (i >= part.length) { res.end(); return; } res.write(part.subarray(i, i + 2048)); i += 2048; setTimeout(step, b.slowMs); };
    step();
  };
  const server = http.createServer((req, res) => {
    const url = decodeURIComponent((req.url ?? '/').split('?')[0]!);
    seen.push({ path: url, ...(req.headers.range ? { range: req.headers.range } : {}), ...(req.headers.authorization ? { auth: req.headers.authorization } : {}) });
    if (url === `/api/models/${REPO}`) { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(listing ?? { sha: REV, gated: false, siblings: Object.entries(blobs).map(([p, b]) => ({ rfilename: p, size: b.body.length, lfs: { sha256: sha(b.body), size: b.body.length } })) })); return; }
    const resolve = `/${REPO}/resolve/${REV}/`;
    if (url.startsWith(resolve)) {
      const p = url.slice(resolve.length), b = blobs[p];
      if (!b) { res.writeHead(404).end(); return; }
      res.writeHead(302, { location: `/storage/${encodeURIComponent(p)}`, ...(b.offer ? { 'x-linked-etag': `"${sha(b.body)}"` } : {}) }).end();
      return;
    }
    if (url.startsWith('/storage/')) { const b = blobs[url.slice('/storage/'.length)]; if (b) { serve(b, req, res); return; } }
    res.writeHead(404).end();
  });
  servers.push(server);
  const port = await new Promise<number>(r => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)));
  return { base: `http://127.0.0.1:${port}`, seen, asked: (p: string) => seen.filter(s => s.path === `/storage/${p}`) };
}

async function until(test: () => boolean, ms = 8_000): Promise<void> {
  const end = Date.now() + ms;
  while (!test()) { if (Date.now() > end) throw new Error('timed out waiting'); await new Promise(r => setTimeout(r, 20)); }
}
const DRIVE: DriveSpace = { freeBytes: 500 * GIB, totalBytes: 1000 * GIB };
function library(dataDir: string, base: string, more: Partial<ConstructorParameters<typeof ModelLibrary>[0]> = {}) {
  const l = new ModelLibrary({ dataDir, drive: async () => DRIVE, allowLoopbackHttp: true, hubBase: base, ...more });
  libraries.push(l);
  return l;
}

const A = body(3), B = body(5), C = body(7, 20_000);
const FILES = { 'Q4_K_M/tiny-Q4_K_M-00001-of-00002.gguf': A, 'Q4_K_M/tiny-Q4_K_M-00002-of-00002.gguf': B, 'mmproj-tiny-F16.gguf': C };
const input = (folder: string, over: Partial<SetInput> = {}): SetInput => ({ repo: REPO, revision: REV, folder, files: Object.entries(FILES).map(([p, b]) => ({ path: p, bytes: b.length, sha256: sha(b) })), ...over });
const blobsOf = (over: Record<string, Partial<Blob>> = {}) => Object.fromEntries(Object.entries(FILES).map(([p, b]) => [p, { body: b, offer: true, ...over[p] }]));

function setup(base: string, more: Partial<ConstructorParameters<typeof ModelLibrary>[0]> = {}) {
  const data = path.join(tmp(), 'data'), folder = tmp();
  const lib = library(data, base, more);
  lib.addFolder(folder);
  return { lib, data, folder, dir: path.join(folder, 'someone--tiny-GGUF') };
}

describe('Fetching a set', () => {
  it('fetches three files one after another into <owner>--<name>, each keeping its sub-folder and verified against the list', async () => {
    const s = await hub(blobsOf()), { lib, folder, dir } = setup(s.base);
    const started = await lib.startSet(input(folder));
    expect(started).toMatchObject({ state: 'running', repo: REPO, revision: REV, dir, totalBytes: A.length + B.length + C.length, from: "Hugging Face's file list" });
    await lib.settledSet();
    const v = lib.setView()!;
    expect(v).toMatchObject({ state: 'done', current: null, doneBytes: v.totalBytes, detail: expect.stringMatching(/^3 files saved and verified\. In /) });
    expect(v.files.map(f => f.state)).toEqual(['done', 'done', 'done']);
    expect(fs.readFileSync(path.join(dir, 'Q4_K_M', 'tiny-Q4_K_M-00001-of-00002.gguf')).equals(A)).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'Q4_K_M', 'tiny-Q4_K_M-00002-of-00002.gguf')).equals(B)).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'mmproj-tiny-F16.gguf')).equals(C)).toBe(true);
    expect(lib.download()).toMatchObject({ state: 'done', set: REPO, checksum: { source: 'list', sourceDetail: "Hugging Face's file list", verified: true }, detail: expect.stringMatching(/matches the one in Hugging Face's file list/) });
    // the addresses were built from the repository, the commit and the path, and no sign-in was sent
    expect(s.seen.filter(x => x.path.includes('/resolve/')).map(x => x.path)).toEqual(Object.keys(FILES).map(p => `/${REPO}/resolve/${REV}/${p}`));
    expect(s.seen.some(x => x.auth)).toBe(false);
    // the plan stays beside the files, every file marked verified, no part left
    const note = JSON.parse(fs.readFileSync(path.join(dir, '.agentic-os-set.json'), 'utf8'));
    expect(note).toMatchObject({ version: 1, repo: REPO, revision: REV, files: Object.keys(FILES).map(p => ({ path: p, verified: true })) });
    expect(JSON.stringify(note)).not.toMatch(/token|authorization|cookie/i);
    expect(fs.readdirSync(path.join(dir, 'Q4_K_M')).sort()).toEqual(['tiny-Q4_K_M-00001-of-00002.gguf', 'tiny-Q4_K_M-00002-of-00002.gguf']);
    expect(fs.readdirSync(folder)).toEqual(['someone--tiny-GGUF']);
    // and the same choice again: everything is already there and was verified here
    await lib.startSet(input(folder));
    await lib.settledSet();
    expect(lib.setView()).toMatchObject({ state: 'done', detail: expect.stringMatching(/^3 already there and verified/) });
  });

  it('resumes after a cancel, and after a restart (a new library on the same folders), keeping finished files', async () => {
    const s = await hub(blobsOf({ 'Q4_K_M/tiny-Q4_K_M-00002-of-00002.gguf': { slowMs: 25 } })), { lib, data, folder, dir } = setup(s.base);
    await lib.startSet(input(folder));
    await until(() => lib.setView()?.current === 1 && (lib.download()?.receivedBytes ?? 0) > 4096);
    const cancelled = await lib.cancelSet();
    expect(cancelled).toMatchObject({ state: 'cancelled', detail: expect.stringMatching(/Cancelled at file 2 of 3.*1 file is in place, and the part of the file it was on is kept/) });
    const part = path.join(dir, 'Q4_K_M', 'tiny-Q4_K_M-00002-of-00002.gguf.part');
    const kept = fs.statSync(part).size;
    expect(kept).toBeGreaterThan(0);
    expect((await lib.report(true)).folders[0]!.partials).toEqual([expect.objectContaining({ fileName: 'tiny-Q4_K_M-00002-of-00002.gguf', set: REPO })]);
    await expect(lib.cancelSet()).rejects.toMatchObject({ code: 'CONFLICT' });
    // a restart: the first library closes, a second one opens the same data and folder
    await lib.shutdown();
    const again = library(data, s.base);
    await again.startSet(input(folder));
    await again.settledSet();
    expect(again.setView()).toMatchObject({ state: 'done' });
    expect(again.setView()!.files[0]).toMatchObject({ state: 'done', detail: 'Already there, verified when this set fetched it.' });
    expect(s.asked('Q4_K_M/tiny-Q4_K_M-00001-of-00002.gguf')).toHaveLength(1);
    expect(s.asked('Q4_K_M/tiny-Q4_K_M-00002-of-00002.gguf').at(-1)).toMatchObject({ range: expect.stringMatching(/^bytes=\d+-$/) });
    expect(Number(/\d+/.exec(s.asked('Q4_K_M/tiny-Q4_K_M-00002-of-00002.gguf').at(-1)!.range!)![0])).toBeGreaterThanOrEqual(kept);
    expect(fs.readFileSync(path.join(dir, 'Q4_K_M', 'tiny-Q4_K_M-00002-of-00002.gguf')).equals(B)).toBe(true);
    expect(fs.existsSync(part)).toBe(false);
  }, 30_000);

  it('a wrong hash on the second file stops the set there, deletes that file\'s part, keeps the first and never asks for the third', async () => {
    const s = await hub(blobsOf({ 'Q4_K_M/tiny-Q4_K_M-00002-of-00002.gguf': { offer: false } })), { lib, folder, dir } = setup(s.base);
    const wrong = input(folder);
    wrong.files[1]!.sha256 = 'c'.repeat(64);
    await lib.startSet(wrong);
    await lib.settledSet();
    expect(lib.setView()).toMatchObject({ state: 'failed', detail: expect.stringMatching(/^File 2 of 3, Q4_K_M\/tiny-Q4_K_M-00002-of-00002\.gguf, failed: This isn’t the file that was published/) });
    expect(lib.setView()!.files.map(f => f.state)).toEqual(['done', 'failed', 'waiting']);
    expect(fs.readdirSync(path.join(dir, 'Q4_K_M'))).toEqual(['tiny-Q4_K_M-00001-of-00002.gguf']);
    expect(s.asked('mmproj-tiny-F16.gguf')).toHaveLength(0);
    // when the server offers its own SHA-256 and it disagrees with the list, nothing of that file is written at all
    const s2 = await hub(blobsOf()), t = setup(s2.base);
    const off = input(t.folder);
    off.files[0]!.sha256 = 'd'.repeat(64);
    await t.lib.startSet(off);
    await t.lib.settledSet();
    expect(t.lib.setView()).toMatchObject({ state: 'failed', detail: expect.stringMatching(/The SHA-256 in Hugging Face's file list \(dddddddddddd…\) differs from the one the server offers/) });
    expect(fs.readdirSync(t.dir)).toEqual(['.agentic-os-set.json']);
    expect(s2.asked('Q4_K_M/tiny-Q4_K_M-00002-of-00002.gguf')).toHaveLength(0);
  });

  it('refuses before the first byte when the drive is short of room for the whole set', async () => {
    const s = await hub(blobsOf()), { lib, folder, dir } = setup(s.base, { drive: async () => ({ freeBytes: 100_000, totalBytes: GIB }), reserveBytes: 0 });
    await expect(lib.startSet(input(folder))).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/^Not enough space for the set: it needs 140,000 bytes more, and the drive has 100,000 bytes free/) });
    expect(s.seen).toHaveLength(0);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('never overwrites: a file of the right size is already there (not checked unless asked), another size refuses the set', async () => {
    const s = await hub(blobsOf()), { lib, folder, dir } = setup(s.base);
    fs.mkdirSync(path.join(dir, 'Q4_K_M'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'Q4_K_M', 'tiny-Q4_K_M-00001-of-00002.gguf'), A);
    await lib.startSet(input(folder));
    await lib.settledSet();
    expect(lib.setView()).toMatchObject({ state: 'done', detail: expect.stringMatching(/^2 files saved and verified; 1 already there, not checked\./) });
    expect(lib.setView()!.files[0]).toMatchObject({ state: 'present', detail: 'Already there, not checked.' });
    expect(s.asked('Q4_K_M/tiny-Q4_K_M-00001-of-00002.gguf')).toHaveLength(0);
    // another size: refused before anything is asked, and the file is left as it was
    const t = setup(s.base), mine = path.join(t.dir, 'mmproj-tiny-F16.gguf');
    fs.mkdirSync(t.dir, { recursive: true });
    fs.writeFileSync(mine, 'mine');
    const asked = s.seen.length;
    await expect(t.lib.startSet(input(t.folder))).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/already in .* at another size.*never overwrites/) });
    expect(s.seen.length).toBe(asked);
    expect(fs.readFileSync(mine, 'utf8')).toBe('mine');
    // the right size but other bytes, with its SHA-256 asked for: the set fails on it and changes nothing
    const u = setup(s.base), same = path.join(u.dir, 'mmproj-tiny-F16.gguf');
    fs.mkdirSync(u.dir, { recursive: true });
    fs.writeFileSync(same, Buffer.alloc(C.length, 1));
    await u.lib.startSet(input(u.folder, { checkExisting: true }));
    await u.lib.settledSet();
    expect(u.lib.setView()).toMatchObject({ state: 'failed', detail: expect.stringMatching(/File 3 of 3, mmproj-tiny-F16\.gguf, is already there with the right size but another SHA-256.*never overwrites/) });
    expect(fs.readFileSync(same).equals(Buffer.alloc(C.length, 1))).toBe(true);
  });

  it('refuses a path that would climb out of the set\'s folder, a revision that is not a commit, and a file without a hash', async () => {
    const s = await hub(blobsOf()), { lib, folder } = setup(s.base);
    for (const p of ['../evil.gguf', 'Q4_K_M/../../evil.gguf', '/abs.gguf', 'C:/x.gguf', 'a\\b.gguf', 'x.exe']) await expect(lib.startSet(input(folder, { files: [{ path: p, bytes: 10, sha256: 'a'.repeat(64) }] }))).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(lib.startSet(input(folder, { revision: 'main' }))).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringMatching(/pinned commit/) });
    await expect(lib.startSet(input(folder, { repo: 'a/../b' }))).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(lib.startSet(input(folder, { files: [{ path: 'a.gguf', bytes: 10, sha256: '' }] }))).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringMatching(/always verified/) });
    await expect(lib.startSet(input(tmp()))).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringMatching(/folder of the library/) });
    expect(s.seen).toHaveLength(0);
  });

  it('one set at a time, never beside a single download, and the reverse', async () => {
    const s = await hub(blobsOf({ 'Q4_K_M/tiny-Q4_K_M-00001-of-00002.gguf': { slowMs: 25 } })), { lib, folder } = setup(s.base);
    await lib.startSet(input(folder));
    await expect(lib.startSet(input(folder))).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/A set from someone\/tiny-GGUF is downloading/) });
    await expect(lib.startDownload({ url: `${s.base}/storage/x.gguf`, folder })).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/A set from/) });
    await expect(lib.cancelDownload()).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/cancel the set/) });
    expect(lib.pauseSource().work()).toEqual([expect.objectContaining({ title: expect.stringMatching(/^Model set download: someone\/tiny-GGUF \(file 1 of 3\)$/) })]);
    await lib.cancelSet();
    // the reverse: a single download runs, and no set starts beside it
    await lib.startDownload({ url: `${s.base}/storage/${encodeURIComponent('Q4_K_M/tiny-Q4_K_M-00001-of-00002.gguf')}`, folder, fileName: 'single.gguf' });
    await expect(lib.startSet(input(folder))).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/One download at a time/) });
    await lib.cancelDownload();
  }, 30_000);

  it('nothing starts while paused; a set in flight stops at the pause, keeps what it has and does not restart by itself', async () => {
    let held: string | undefined = 'Lattice Aspect is paused (holding new work).';
    const s = await hub(blobsOf({ 'Q4_K_M/tiny-Q4_K_M-00002-of-00002.gguf': { slowMs: 25 } })), { lib, folder, dir } = setup(s.base, { pause: { holding: () => held } });
    await expect(lib.startSet(input(folder))).rejects.toMatchObject({ code: 'PAUSED', message: expect.stringMatching(/The set was not started/) });
    expect(s.seen).toHaveLength(0);
    held = undefined;
    await lib.startSet(input(folder));
    await until(() => lib.setView()?.current === 1 && (lib.download()?.receivedBytes ?? 0) > 0);
    held = 'Lattice Aspect is paused (draining).';
    await lib.settledSet();
    expect(lib.setView()).toMatchObject({ state: 'stopped', detail: expect.stringMatching(/Stopped because Lattice Aspect is paused at file 2 of 3.*doesn’t start again/) });
    expect(fs.existsSync(path.join(dir, 'Q4_K_M', 'tiny-Q4_K_M-00002-of-00002.gguf.part'))).toBe(true);
    held = undefined;
    const asked = s.seen.length;
    await new Promise(r => setTimeout(r, 400));
    expect(lib.setView()!.state).toBe('stopped');
    expect(s.seen.length).toBe(asked);
    expect(s.asked('mmproj-tiny-F16.gguf')).toHaveLength(0);
  }, 30_000);

  it('enforces the Hugging Face host allowlist on every set redirect and excludes presigned query strings from error details', async () => {
    const evilSeen: string[] = [];
    const evil = http.createServer((req, res) => { evilSeen.push(req.url ?? ''); res.writeHead(200).end(A); });
    servers.push(evil);
    const evilPort = await new Promise<number>(r => evil.listen(0, '127.0.0.1', () => r((evil.address() as AddressInfo).port)));

    // Hub stand-in on 127.0.0.1 redirects to a disallowed host (localhost, not 127.0.0.1 or *.hf.co) with a presigned query string
    const redirector = http.createServer((req, res) => {
      const u = decodeURIComponent((req.url ?? '/').split('?')[0]!);
      if (u.startsWith(`/${REPO}/resolve/${REV}/`) || u === '/direct.gguf') {
        res.writeHead(302, { location: `http://localhost:${evilPort}/steal.gguf?X-Amz-Signature=top-secret-presigned-val` }).end();
        return;
      }
      res.writeHead(404).end();
    });
    servers.push(redirector);
    const rPort = await new Promise<number>(r => redirector.listen(0, '127.0.0.1', () => r((redirector.address() as AddressInfo).port)));

    const { lib, folder, dir } = setup(`http://127.0.0.1:${rPort}`);
    await lib.startSet(input(folder, { files: [{ path: 'Q4_K_M/tiny-Q4_K_M-00001-of-00002.gguf', bytes: A.length, sha256: sha(A) }] }));
    await lib.settledSet();
    const view = lib.setView()!;
    expect(view.state).toBe('failed');
    expect(view.detail).toMatch(/one of Hugging Face's own hosts/);
    expect(view.detail).not.toContain('top-secret-presigned-val');
    expect(lib.download()?.detail ?? '').not.toContain('top-secret-presigned-val');
    expect(evilSeen).toHaveLength(0);
    expect(fs.existsSync(path.join(dir, 'Q4_K_M', 'tiny-Q4_K_M-00001-of-00002.gguf'))).toBe(false);

    // Direct startDownload against the Hub origin enforces the same host allowlist and strips presigned query strings from refusals
    await expect(lib.startDownload({ url: `http://127.0.0.1:${rPort}/direct.gguf`, folder })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringMatching(/one of Hugging Face's own hosts/),
    });
    expect(lib.download()?.detail ?? '').not.toContain('top-secret-presigned-val');
    expect(evilSeen).toHaveLength(0);
  });
});

// ------------------------------------------------------------------------------------------------ the routes

const CATALOG = (files: unknown[]) => JSON.stringify({ version: 1, models: [{ id: 'tiny', name: 'Tiny', kind: 'text', source: { kind: 'huggingface', repo: REPO, revision: REV }, files }] });

describe('The routes for Hugging Face and sets', () => {
  it('only the owner\'s page (page key, approval token, Origin) looks at a repository, starts or cancels a set', async () => {
    const s = await hub(blobsOf());
    const h = testApp(), folder = tmp();
    h.ctx.localModels = library(h.config.dataDir, s.base, { pause: h.ctx.pause });
    h.ctx.localModels.addFolder(folder);
    const owner = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
    const partial = [{ ...owner, ...NO_PAGE_KEY }, { origin: 'http://127.0.0.1:4871' }, { 'x-agentic-os-approval': h.ctx.orchestration.approvalToken }];
    for (const headers of partial) {
      expect((await call(h.app, 'POST', '/api/local/models/hub/files', { repo: REPO }, headers)).status).toBe(403);
      expect((await call(h.app, 'POST', '/api/local/models/hub/download', input(folder), headers)).status).toBe(403);
      expect((await call(h.app, 'POST', '/api/local/models/hub/cancel', {}, headers)).status).toBe(403);
      expect((await call(h.app, 'POST', '/api/local/models/catalog/download', { model: 'tiny', folder }, headers)).status).toBe(403);
    }
    expect(s.seen).toHaveLength(0);
    // Look: choices with a fit (no hardware reading is held, so it says so) and the projector apart
    const look = await call(h.app, 'POST', '/api/local/models/hub/files', { repo: REPO }, owner);
    expect(look.status).toBe(200);
    expect(look.json).toMatchObject({ repo: REPO, revision: 'main', sha: REV, gated: false, fileCount: 3, hardwareAt: null, choices: [{ label: 'Q4_K_M', folder: 'Q4_K_M', offered: true, parts: { found: 2, expected: 2 }, fit: { verdict: 'unknown' } }], projectors: [{ path: 'mmproj-tiny-F16.gguf', offered: true }] });
    expect((await call(h.app, 'POST', '/api/local/models/hub/files', { repo: 'not a repo' }, owner)).json).toMatchObject({ code: 'BAD_REQUEST' });
    // paused: the set is refused
    await h.ctx.pause.setLevel('hold', 'test');
    expect((await call(h.app, 'POST', '/api/local/models/hub/download', input(folder), owner)).json).toMatchObject({ code: 'PAUSED' });
    await h.ctx.pause.setLevel('off', 'test');
    const started = await call(h.app, 'POST', '/api/local/models/hub/download', input(folder), owner);
    expect(started.json).toMatchObject({ state: 'running', repo: REPO });
    await h.ctx.localModels.settledSet();
    expect((await call(h.app, 'GET', '/api/local/models/download')).json).toMatchObject({ download: { set: REPO }, set: { state: 'done', repo: REPO } });
    expect((await call(h.app, 'GET', '/api/local/models')).json.set).toMatchObject({ state: 'done' });
    expect((await call(h.app, 'POST', '/api/local/models/hub/cancel', {}, owner)).json).toMatchObject({ code: 'CONFLICT' });
  }, 30_000);

  it('fetches a catalog model with its own files and hashes; one without a hash is not fetchable, said plainly', async () => {
    const s = await hub(blobsOf());
    const h = testApp(), folder = tmp();
    h.ctx.localModels = library(h.config.dataDir, s.base, { pause: h.ctx.pause });
    h.ctx.localModels.addFolder(folder);
    const owner = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
    fs.mkdirSync(path.join(h.config.dataDir, 'local-catalog'), { recursive: true });
    const [pa, pb, pc] = Object.keys(FILES) as [string, string, string];
    fs.writeFileSync(path.join(h.config.dataDir, 'local-catalog', 'mine.json'), CATALOG([{ path: pa, role: 'model', bytes: A.length, sha256: sha(A) }, { path: pb, role: 'shard', bytes: B.length, sha256: sha(B) }, { path: pc, role: 'projector', bytes: C.length, sha256: sha(C) }]));
    const r = await call(h.app, 'POST', '/api/local/models/catalog/download', { model: 'tiny', folder }, owner);
    expect(r.json).toMatchObject({ state: 'running', from: 'the catalog', files: [{ path: pa }, { path: pb }] });
    await h.ctx.localModels.settledSet();
    expect(h.ctx.localModels.setView()).toMatchObject({ state: 'done' });
    expect(h.ctx.localModels.download()).toMatchObject({ checksum: { source: 'list', sourceDetail: 'the catalog', verified: true } });
    expect(s.asked(pc)).toHaveLength(0);
    expect((await call(h.app, 'POST', '/api/local/models/catalog/download', { model: 'nope', folder }, owner)).json).toMatchObject({ code: 'NOT_FOUND' });
    expect((await call(h.app, 'POST', '/api/local/models/catalog/download', { model: 'tiny', folder, roles: ['vae'] }, owner)).json).toMatchObject({ code: 'BAD_REQUEST' });
    // a model whose file carries no SHA-256 in the catalog (the catalog is read again after its 15 s, so a fresh service)
    const h2 = testApp(), folder2 = tmp();
    h2.ctx.localModels = library(h2.config.dataDir, s.base, { pause: h2.ctx.pause });
    h2.ctx.localModels.addFolder(folder2);
    fs.mkdirSync(path.join(h2.config.dataDir, 'local-catalog'), { recursive: true });
    fs.writeFileSync(path.join(h2.config.dataDir, 'local-catalog', 'mine.json'), CATALOG([{ path: pa, role: 'model', bytes: A.length }]));
    const owner2 = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h2.ctx.orchestration.approvalToken };
    const asked = s.seen.length;
    const refused = await call(h2.app, 'POST', '/api/local/models/catalog/download', { model: 'tiny', folder: folder2 }, owner2);
    expect(refused.status).toBe(400);
    expect(refused.json.error).toMatch(/Tiny cannot be fetched: tiny-Q4_K_M-00001-of-00002\.gguf has no SHA-256 in the catalog, and a set is always verified/);
    expect(s.seen.length).toBe(asked);
  }, 30_000);
});
