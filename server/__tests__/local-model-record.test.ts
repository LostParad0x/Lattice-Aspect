import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { ModelLibrary, type DriveSpace } from '../local/models.js';
import { libraryFileOf } from '../../shared/local-setup.js';
import { filesPresent } from '../../shared/local-oneclick.js';
import { hubFilesPresent } from '../../shared/local-hub-search.js';
import type { CatalogModel } from '../../shared/local-catalog.js';
import { recordWords, type LibraryReport } from '../../shared/local-models.js';

/**
 * A file must never sit under a record that claims a check it did not pass (2026-11-23). Found on the owner's PC: a starter
 * model's file was the publisher's file followed by a second copy of its own last 1,361,931 bytes, under a set record that
 * said it was verified. Measured there: the publisher never changed the file (the same size and SHA-256 at every commit of
 * the repository), and the file's first 2,740,937,888 bytes hash to the catalog's SHA-256; two downloader processes had
 * written the same part at once (one left running after its shell was stopped, one started on the same folder, which
 * resumed from the size it read while the first still wrote). Each test here makes that, or one of its neighbours, on
 * stand-ins: two model libraries (as two processes would be) on one folder, a writer that adds bytes behind the download's
 * back, and a stand-in Hugging Face whose main differs from the pinned commit. Every byte comes from a stand-in on
 * 127.0.0.1; every file is under a temporary folder this test made; no model server is started.
 */

const GIB = 1024 ** 3;
const REPO = 'someone/tiny-GGUF', PIN = 'a'.repeat(40), MAIN = 'b'.repeat(40), FILE = 'tiny-Q4_K_M.gguf';
const dirs: string[] = [], servers: http.Server[] = [], libraries: ModelLibrary[] = [];
afterEach(async () => {
  for (const l of libraries.splice(0)) await l.shutdown().catch(() => undefined);
  for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise<void>(r => s.close(() => r())); }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch { /* left for the OS */ } }
});
const tmp = () => { const d = fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'mrec-')); dirs.push(d); return d; };
const body = (seed: number, n: number) => Buffer.from(Array.from({ length: n }, (_, i) => (i * seed + seed) & 0xff));
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const PINNED = body(3, 60_000), NEWER = body(5, 61_000);

/** A stand-in Hugging Face with two commits of one repository: the pinned one and a newer main whose file of the same name
 * is another file. slowMs: each 2 KiB of a file's body comes that long after the last. */
async function hub(o: { slowMs?: number } = {}): Promise<{ base: string; asked: () => number }> {
  let asked = 0;
  const blobs: Record<string, Buffer> = { [PIN]: PINNED, [MAIN]: NEWER };
  const listing = (rev: string) => ({ sha: rev, gated: false, siblings: [{ rfilename: FILE, size: blobs[rev]!.length, lfs: { sha256: sha(blobs[rev]!), size: blobs[rev]!.length } }] });
  const server = http.createServer((req, res) => {
    const url = decodeURIComponent((req.url ?? '/').split('?')[0]!);
    if (url === `/api/models/${REPO}`) { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(listing(MAIN))); return; }
    if (url === `/api/models/${REPO}/revision/${PIN}`) { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(listing(PIN))); return; }
    const m = new RegExp(`^/${REPO}/resolve/([a-f0-9]{40})/${FILE.replace(/\./g, '\\.')}$`).exec(url);
    const b = m ? blobs[m[1]!] : undefined;
    if (!b) { res.writeHead(404).end(); return; }
    asked += 1;
    const r = /^bytes=(\d+)-$/.exec(req.headers.range ?? ''), start = r ? Number(r[1]) : 0, part = b.subarray(start);
    const headers = { etag: `"${sha(b).slice(0, 8)}"`, 'content-length': part.length, 'content-type': 'application/octet-stream' };
    if (r) res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${b.length - 1}/${b.length}` }); else res.writeHead(200, headers);
    if (!o.slowMs) { res.end(part); return; }
    let i = 0;
    const step = () => { if (res.destroyed || res.writableEnded) return; if (i >= part.length) { res.end(); return; } res.write(part.subarray(i, i + 2048)); i += 2048; setTimeout(step, o.slowMs); };
    step();
  });
  servers.push(server);
  const port = await new Promise<number>(r => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)));
  return { base: `http://127.0.0.1:${port}`, asked: () => asked };
}

async function until(test: () => boolean, ms = 8_000): Promise<void> {
  const end = Date.now() + ms;
  while (!test()) { if (Date.now() > end) throw new Error('timed out waiting'); await new Promise(r => setTimeout(r, 10)); }
}
const DRIVE: DriveSpace = { freeBytes: 500 * GIB, totalBytes: 1000 * GIB };
/** A model library with its own data folder (as another process would have) on the given library folder. */
function library(base: string, folder: string) {
  const l = new ModelLibrary({ dataDir: path.join(tmp(), 'data'), drive: async () => DRIVE, allowLoopbackHttp: true, hubBase: base });
  libraries.push(l);
  l.addFolder(folder);
  return l;
}
const pinnedSet = (folder: string) => ({ repo: REPO, revision: PIN, folder, files: [{ path: FILE, bytes: PINNED.length, sha256: sha(PINNED) }] });
const CATALOG_MODEL: CatalogModel = { id: 'tiny', name: 'Tiny (Q4_K_M)', kind: 'text', source: { kind: 'huggingface', repo: REPO, revision: PIN }, files: [{ path: FILE, role: 'model', bytes: PINNED.length, sha256: sha(PINNED) }] };
const noteOf = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, '.agentic-os-set.json'), 'utf8'));

describe('One writer per file, and a record only of what was checked', () => {
  it('a second downloader on the same folder (another process) is refused while the first writes; the first leaves exactly the checked file', async () => {
    const s = await hub({ slowMs: 15 }), folder = tmp(), dir = path.join(folder, 'someone--tiny-GGUF');
    const first = library(s.base, folder), second = library(s.base, folder);
    await first.startSet(pinnedSet(folder));
    await until(() => (first.download()?.receivedBytes ?? 0) > 8192);
    // the owner's PC: the second resumed the part from the size it read while the first still wrote
    await expect(second.startSet(pinnedSet(folder))).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/is being downloaded into .* by another Lattice Aspect download right now.*the set wasn’t started/) });
    // the first carries on untouched
    expect(first.download()?.state).toBe('downloading');
    await first.settledSet();
    expect(first.setView()).toMatchObject({ state: 'done' });
    const placed = fs.readFileSync(path.join(dir, FILE));
    expect(placed.length).toBe(PINNED.length);
    expect(sha(placed)).toBe(sha(PINNED));
    expect(fs.readdirSync(dir).sort()).toEqual(['.agentic-os-set.json', FILE]);
  }, 30_000);

  it('bytes another writer adds to the part while it downloads are found by the size check: nothing is placed or marked verified', async () => {
    const s = await hub({ slowMs: 15 }), folder = tmp(), dir = path.join(folder, 'someone--tiny-GGUF'), part = path.join(dir, `${FILE}.part`);
    const lib = library(s.base, folder);
    // a first run leaves a part; the second run resumes it, appending, as the second process on the owner's PC did
    await lib.startSet(pinnedSet(folder));
    await until(() => (lib.download()?.receivedBytes ?? 0) > 8192);
    await lib.cancelSet();
    await lib.startSet(pinnedSet(folder));
    await until(() => lib.download()?.state === 'downloading' && (lib.download()?.receivedBytes ?? 0) > (lib.download()?.resumedFrom ?? 0) + 4096);
    // a writer that holds no claim (an older build, another tool) adds bytes at the end
    fs.appendFileSync(part, Buffer.alloc(1_000, 7));
    await lib.settledSet();
    expect(lib.setView()).toMatchObject({ state: 'failed', detail: expect.stringMatching(/The file on disk is 61,000 bytes, not the 60,000 that arrived and were checked/) });
    expect(fs.existsSync(path.join(dir, FILE))).toBe(false);
    expect(noteOf(dir).files[0].verified).toBeUndefined();
  }, 30_000);

  it('the record names the commit and hash that were checked and the file\'s time, and says when it no longer holds (the owner\'s file)', async () => {
    const s = await hub(), folder = tmp(), dir = path.join(folder, 'someone--tiny-GGUF');
    const lib = library(s.base, folder);
    await lib.startSet(pinnedSet(folder));
    await lib.settledSet();
    const entry = noteOf(dir).files[0];
    expect(entry).toMatchObject({ path: FILE, bytes: PINNED.length, sha256: sha(PINNED), verified: true, revision: PIN, mtimeMs: expect.any(Number), checkedAt: expect.any(String) });
    let model = (await lib.report(true)).models[0]!;
    expect(model.record).toEqual({ repo: REPO, revision: PIN, sha256: sha(PINNED), bytes: PINNED.length, verified: true, holds: true, dated: true });
    expect(libraryFileOf(CATALOG_MODEL, await lib.report(true))?.path).toBe(path.join(dir, FILE));
    // the owner's case: the same file with a second copy of its last bytes after it, under the record from before
    // 2026-11-23 (no time kept): the record no longer holds, the file is not the catalog's, and the one-press card says so
    const note = noteOf(dir);
    delete note.files[0].mtimeMs; delete note.files[0].checkedAt; delete note.files[0].revision;
    fs.writeFileSync(path.join(dir, '.agentic-os-set.json'), JSON.stringify(note));
    // (a record from before 2026-11-23 that still holds by its size says only that)
    const old = (await lib.report(true)).models[0]!;
    expect(old.record).toMatchObject({ verified: true, holds: true, dated: false });
    expect(recordWords(old)).toMatch(/^Its set's record says it was verified .* The record is from before 2026-11-23 and keeps no time, so only its size is known to be the same since/);
    fs.appendFileSync(path.join(dir, FILE), PINNED.subarray(PINNED.length - 1_337));
    const report = await lib.report(true);
    model = report.models[0]!;
    expect(model.record).toMatchObject({ verified: true, holds: false, why: 'it is 61,337 bytes now (1,337 more)', revision: PIN, dated: false });
    expect(recordWords(model)).toBe(`Its set's record says it was saved and verified as 60,000 bytes of ${REPO} at aaaaaaa, but it is 61,337 bytes now (1,337 more), so that check does not hold for it. Lattice Aspect treats it as a file it has not checked.`);
    expect(libraryFileOf(CATALOG_MODEL, report)).toBeUndefined();
    expect(filesPresent(CATALOG_MODEL, report)).toMatchObject({ missing: [{ path: FILE }], unlike: { path: path.join(dir, FILE) } });
    // and a later set with the same choice is refused, since nothing is ever overwritten
    await expect(lib.startSet(pinnedSet(folder))).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/at another size/) });
  }, 30_000);

  it('a newer revision downloaded from a search lands beside the pinned record, never as the pinned file, and is known as another revision', async () => {
    const s = await hub(), folder = tmp(), dir = path.join(folder, 'someone--tiny-GGUF');
    const lib = library(s.base, folder);
    // Find a model on Hugging Face reads main and fetches at main's commit (routes.ts: hubPick, then startSet)
    const listing = await lib.hubFiles(REPO);
    expect(listing.sha).toBe(MAIN);
    const atMain = { repo: REPO, revision: listing.sha, folder, files: listing.files.filter(f => f.path === FILE).map(f => ({ path: f.path, bytes: f.bytes!, sha256: f.sha256! })) };
    await lib.startSet(atMain);
    await lib.settledSet();
    expect(lib.setView()).toMatchObject({ state: 'done' });
    const report = await lib.report(true);
    expect(report.models[0]!.record).toMatchObject({ revision: MAIN, sha256: sha(NEWER), bytes: NEWER.length, verified: true, holds: true });
    // not the catalog's pinned file, and not "not on this PC" either: this model at another revision, by the Hub's own list
    expect(libraryFileOf(CATALOG_MODEL, report)).toBeUndefined();
    expect(filesPresent(CATALOG_MODEL, report)).toMatchObject({ missing: [{ path: FILE }], otherRevision: { path: path.join(dir, FILE) } });
    expect(filesPresent(CATALOG_MODEL, report).unlike).toBeUndefined();
    // and the pinned set into that folder is refused before a byte: the newer file is never overwritten
    await expect(lib.startSet(pinnedSet(folder))).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/at another size/) });
    expect(noteOf(dir).files).toEqual([expect.objectContaining({ path: FILE, revision: MAIN, verified: true })]);
  }, 30_000);

  it('a file of the pinned name and size that its record verified as another revision\'s is not taken for the pinned one', () => {
    const report = { at: '', tookMs: 0, folders: [], download: null, notes: [], models: [{ id: 'x', folder: 'D:\\M', path: `D:\\M\\someone--tiny-GGUF\\${FILE}`, relative: `someone--tiny-GGUF\\${FILE}`, fileName: FILE, format: 'gguf', role: 'model', bytes: PINNED.length, parts: { found: 1, expected: null }, modifiedAt: '', header: null, usedBy: [], record: { repo: REPO, revision: MAIN, sha256: 'c'.repeat(64), bytes: PINNED.length, verified: true, holds: true } }] } as unknown as LibraryReport;
    expect(libraryFileOf(CATALOG_MODEL, report)).toBeUndefined();
    expect(filesPresent(CATALOG_MODEL, report).present).toBeUndefined();
    expect(hubFilesPresent({ files: [{ path: FILE, bytes: PINNED.length, sha256: sha(PINNED) }] }, report).present).toBeUndefined();
    // a record that is not verified, or no longer holds, says nothing about the bytes: name and size decide, as before
    for (const r of [{ verified: false, holds: true }, { verified: true, holds: false }]) {
      const loose = { ...report, models: [{ ...report.models[0]!, record: { ...report.models[0]!.record!, ...r } }] };
      expect(libraryFileOf(CATALOG_MODEL, loose)?.fileName).toBe(FILE);
    }
  });

  it('a second set into the same folder keeps the first one\'s record of its file, with the commit it was checked at', async () => {
    const s = await hub(), folder = tmp(), dir = path.join(folder, 'someone--tiny-GGUF');
    const lib = library(s.base, folder);
    await lib.startSet(pinnedSet(folder));
    await lib.settledSet();
    // another choice from the same repository at main (a search download of another file), here the same file renamed
    fs.mkdirSync(path.join(dir, 'other'), { recursive: true });
    const other = { repo: REPO, revision: MAIN, folder, files: [{ path: FILE, bytes: PINNED.length, sha256: sha(PINNED) }, { path: 'other/extra.gguf', bytes: 10, sha256: 'd'.repeat(64) }] };
    fs.writeFileSync(path.join(dir, 'other', 'extra.gguf'), 'x'.repeat(10));
    await lib.startSet(other);
    await lib.settledSet();
    const note = noteOf(dir);
    expect(note.revision).toBe(MAIN);
    // the pinned file: still verified at the commit it was checked at, not at the later run's
    expect(note.files.find((f: { path: string }) => f.path === FILE)).toMatchObject({ verified: true, revision: PIN });
    expect(note.files.find((f: { path: string }) => f.path === 'other/extra.gguf').verified).toBeUndefined();
    // and a set that names only the other file keeps the pinned file's entry
    await lib.startSet({ repo: REPO, revision: MAIN, folder, files: [{ path: 'other/extra.gguf', bytes: 10, sha256: 'd'.repeat(64) }] });
    await lib.settledSet();
    expect(noteOf(dir).files.find((f: { path: string }) => f.path === FILE)).toMatchObject({ verified: true, revision: PIN });
  }, 30_000);
});
