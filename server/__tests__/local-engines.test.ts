import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { testApp, call, NO_PAGE_KEY } from './helpers.js';
import { ModelLibrary, type DriveSpace } from '../local/models.js';
import { LocalCatalog } from '../local/catalog.js';
import { LocalEngines, defaultUnpackRun, type UnpackRun } from '../local/engines.js';
import { LaunchProfiles, executableProblem } from '../local/profiles.js';
import { CapabilityReader } from '../local/capabilities.js';
import { BACKENDS } from '../local/backends.js';
import { BackendDetector } from '../local/detect.js';
import { runCliOffThread } from '../providers/cli-thread.js';
import { archiveEntryProblem, archiveListProblem, installableOf, tagProblem, windowsNameProblem } from '../../shared/local-engines.js';

/**
 * Engines, native (cockpit plan C4, 2026-11-22). Every archive is written by this test into its own temporary folder with a
 * small zip writer (below; tar will not write the hostile ones), every byte comes from a stand-in HTTP server on 127.0.0.1
 * that this test starts and closes (it answers GitHub's release route, the release download address with a redirect to a
 * "storage" path, as GitHub does, and the storage), and the unpacking is Windows' own tar.exe, as in the app. Nothing
 * reaches the network and no real engine is run: a launch profile's server is the stand-in model server
 * (fixtures/fake-model-server.cjs), which ends itself within 20 s.
 */

const GIB = 1024 ** 3;
const REPO = 'ggml-org/llama.cpp', TAG = 'b7136';
const STANDIN = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-model-server.cjs');
const onWindows = process.platform === 'win32';
const dirs: string[] = [], servers: http.Server[] = [], libraries: ModelLibrary[] = [], installers: LocalEngines[] = [], children: ChildProcess[] = [];
afterEach(async () => {
  for (const e of installers.splice(0)) await e.shutdown().catch(() => undefined);
  for (const l of libraries.splice(0)) await l.shutdown().catch(() => undefined);
  for (const c of children.splice(0)) if (c.exitCode === null && c.signalCode === null) { try { c.kill(); } catch { /* gone */ } }
  for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise<void>(r => s.close(() => r())); }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch { /* left for the OS */ } }
});
const tmp = () => { const d = fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'eng-')); dirs.push(d); return d; };
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
async function until(test: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!test()) { if (Date.now() > end) throw new Error('timed out waiting'); await new Promise(r => setTimeout(r, 20)); }
}

// ------------------------------------------------------------------------------------------------ a small zip writer

const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = CRC[(c ^ x) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
/** A .zip of stored (uncompressed) entries, names exactly as given; null makes a folder entry. declared: an uncompressed
 * size to claim for an entry (what tar -tv reports) in place of its real one; links: entries written as Unix symbolic links
 * whose data is the target. */
function zip(entries: Array<[string, string | Buffer | null]>, more: { declared?: Record<string, number>; links?: string[] } = {}): Buffer {
  const parts: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const [name, raw] of entries) {
    const data = raw === null ? Buffer.alloc(0) : Buffer.isBuffer(raw) ? raw : Buffer.from(raw), n = Buffer.from(name, 'utf8'), crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(0, 8); local.writeUInt16LE(0, 10); local.writeUInt16LE(0x21, 12);
    const said = more.declared?.[name] ?? data.length, link = more.links?.includes(name);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(said, 22); local.writeUInt16LE(n.length, 26); local.writeUInt16LE(0, 28);
    parts.push(local, n, data);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0); head.writeUInt16LE(link ? 0x031e : 20, 4); head.writeUInt16LE(20, 6); head.writeUInt16LE(0x0800, 8); head.writeUInt16LE(0, 10); head.writeUInt16LE(0, 12); head.writeUInt16LE(0x21, 14);
    head.writeUInt32LE(crc, 16); head.writeUInt32LE(data.length, 20); head.writeUInt32LE(said, 24); head.writeUInt16LE(n.length, 28); head.writeUInt16LE(0, 30); head.writeUInt16LE(0, 32);
    head.writeUInt16LE(0, 34); head.writeUInt16LE(0, 36); head.writeUInt32LE(link ? (0o120777 << 16) >>> 0 : raw === null ? 0x10 : 0, 38); head.writeUInt32LE(offset, 42);
    central.push(head, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}

const VULKAN_ZIP = `llama-${TAG}-bin-win-vulkan-x64.zip`, CUDA_ZIP = `llama-${TAG}-bin-win-cuda-x64.zip`, CUDART = 'cudart-llama-bin-win-cuda-x64.zip';
const BUILD = zip([['llama-server.exe', 'MZ a stand-in program, never run'], ['ggml-base.dll', 'MZ dll'], ['ggml-vulkan.dll', 'MZ dll'], ['LICENSE', 'MIT'], ['licenses/', null], ['licenses/LICENSE-curl', 'curl']]);
/** The same build with a larger library in it (120 KB), so a slow stand-in takes a couple of seconds to send it. */
const BIG_BUILD = zip([['llama-server.exe', 'MZ a stand-in program, never run'], ['ggml-base.dll', Buffer.alloc(120_000, 9)], ['LICENSE', 'MIT']]);

// ------------------------------------------------------------------------------------------------ a stand-in for GitHub

interface Blob { body: Buffer; digest?: string | null; slowMs?: number }
interface Seen { path: string; range?: string; auth?: string; cookie?: string }
/** before: raw releases listed ahead of the build (newer ones, such as the "latest" v1.0.0 that holds one text file). */
async function github(files: Record<string, Blob>, tag = TAG, before: unknown[] = [], redirectHost?: string): Promise<{ base: string; seen: Seen[]; downloads: () => Seen[] }> {
  const seen: Seen[] = [];
  let base = '';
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
    seen.push({ path: url, ...(req.headers.range ? { range: req.headers.range } : {}), ...(req.headers.authorization ? { auth: req.headers.authorization } : {}), ...(req.headers.cookie ? { cookie: req.headers.cookie } : {}) });
    if (url === `/repos/${REPO}/releases`) {
      const build = { tag_name: tag, published_at: '2026-11-20T08:00:00Z', draft: false, prerelease: true, assets: Object.entries(files).map(([name, b]) => ({ name, size: b.body.length, digest: b.digest === null ? null : `sha256:${b.digest ?? sha(b.body)}`, browser_download_url: `${base}/${REPO}/releases/download/${tag}/${name}` })) };
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify([...before.map(r => (typeof r === 'function' ? r(base) : r)), build]));
      return;
    }
    const dl = `/${REPO}/releases/download/${tag}/`;
    if (url.startsWith(dl) && files[url.slice(dl.length)]) { res.writeHead(302, { location: `${redirectHost ? `http://${redirectHost}:${new URL(base).port}` : ''}/storage/${encodeURIComponent(url.slice(dl.length))}` }).end(); return; }
    // a set's file (the Hub's resolve address), for the one-transfer-at-a-time test
    const hub = /^\/someone\/tiny-GGUF\/resolve\/[0-9a-f]{40}\/(.+)$/.exec(url);
    if (hub && files[hub[1]!]) { res.writeHead(302, { location: `/storage/${encodeURIComponent(hub[1]!)}` }).end(); return; }
    if (url.startsWith('/storage/')) { const b = files[url.slice('/storage/'.length)]; if (b) { serve(b, req, res); return; } }
    res.writeHead(404).end();
  });
  servers.push(server);
  const port = await new Promise<number>(r => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)));
  base = `http://127.0.0.1:${port}`;
  return { base, seen, downloads: () => seen.filter(s => s.path.startsWith('/storage/')) };
}

// ------------------------------------------------------------------------------------------------ the service under test

const engine = (id: string, asset: string, more: Record<string, unknown> = {}) => ({ id, name: `llama.cpp server (${id})`, kind: 'llama-cpp', homepage: 'https://github.com/ggml-org/llama.cpp', licence: 'MIT', native: { route: 'vulkan', binary: 'llama-server.exe', source: { kind: 'github-release', repo: REPO, asset } }, ...more });
const CATALOG = {
  version: 1,
  engines: [
    engine('llama-test-vulkan', 'llama-{tag}-bin-win-vulkan-x64.zip'),
    { ...engine('llama-test-cuda', 'llama-{tag}-bin-win-cuda-x64.zip'), native: { route: 'cuda', binary: 'llama-server.exe', source: { kind: 'github-release', repo: REPO, asset: 'llama-{tag}-bin-win-cuda-x64.zip', extraAssets: [CUDART] } } },
    { ...engine('llama-test-rocm', 'llama-{tag}-bin-win-rocm-x64.zip'), native: { route: 'rocm', binary: 'llama-server.exe', source: { kind: 'github-release', repo: REPO, asset: 'llama-{tag}-bin-win-rocm-x64.zip' } } },
    { id: 'comfy-test', name: 'ComfyUI portable (test)', kind: 'comfyui', homepage: 'https://github.com/Comfy-Org/ComfyUI', native: { route: 'cuda', binary: 'python.exe', source: { kind: 'github-release', repo: 'Comfy-Org/ComfyUI', asset: 'ComfyUI_windows_portable_nvidia.7z' } } },
    { id: 'llama-test-winget', name: 'llama.cpp server (winget)', kind: 'llama-cpp', homepage: 'https://github.com/ggml-org/llama.cpp', native: { route: 'vulkan', binary: 'llama-server.exe', source: { kind: 'winget', packageId: 'ggml.llamacpp' } } },
    { id: 'ollama', name: 'Ollama', kind: 'ollama', homepage: 'https://ollama.com/download/windows', native: { route: 'own', binary: 'ollama.exe', source: { kind: 'installer-page', url: 'https://ollama.com/download/windows' } } },
  ],
};
const DRIVE: DriveSpace = { freeBytes: 500 * GIB, totalBytes: 1000 * GIB };

interface Setup { rename?: (from: string, to: string) => void; fileExists?: (f: string) => boolean; diskPollMs?: number; base?: string; drive?: () => DriveSpace | null; pause?: { holding: () => string | undefined }; run?: UnpackRun; profiles?: () => ReturnType<LaunchProfiles['report']>['profiles']; env?: NodeJS.ProcessEnv; repoRoot?: string; hubBase?: string; folder?: boolean }
function setup(o: Setup = {}) {
  const root = tmp(), data = path.join(root, 'data'), folder = path.join(root, 'engines');
  fs.mkdirSync(folder);
  const lib = new ModelLibrary({ dataDir: data, drive: async () => DRIVE, allowLoopbackHttp: true, ...(o.pause ? { pause: o.pause } : {}), ...(o.hubBase ? { hubBase: o.hubBase } : {}) });
  libraries.push(lib);
  const cat = new LocalCatalog({ dataDir: data, shipped: CATALOG });
  const engines = new LocalEngines({
    dataDir: data, library: () => lib, catalog: () => cat.report(null), releases: { apiBase: o.base ?? 'http://127.0.0.1:9', downloadBase: o.base ?? 'http://127.0.0.1:9' },
    drive: async () => (o.drive ? o.drive() : DRIVE), ...(o.pause ? { pause: o.pause } : {}), ...(o.run ? { run: o.run } : {}), ...(o.profiles ? { profiles: o.profiles } : {}), ...(o.repoRoot ? { repoRoot: o.repoRoot } : {}),
    downloadHosts: ['127.0.0.1'], ...(o.rename ? { rename: o.rename } : {}), ...(o.fileExists ? { fileExists: o.fileExists } : {}), ...(o.diskPollMs ? { diskPollMs: o.diskPollMs } : {}),
    env: o.env ?? { ...process.env, PATH: '', HIP_PATH: '' },
  });
  installers.push(engines);
  if (o.folder !== false) engines.setFolder(folder);
  return { root, data, folder, lib, engines, downloads: path.join(folder, '.downloads') };
}
const unpackDirs = (folder: string) => fs.readdirSync(folder).filter(n => n.startsWith('.unpack-'));
const ID = 'llama-test-vulkan';

// ------------------------------------------------------------------------------------------------ the archive rules (pure)

describe('The archive rules', () => {
  it('refuses absolute paths, drives, "..", backslashes, colons, device names, trailing dots and spaces, and non-ASCII', () => {
    for (const [name, why] of [['/etc/x', /absolute/], ['C:/x.dll', /names a drive/], ['c:x', /names a drive/], ['../x.dll', /climbs out/], ['a/../../x', /climbs out/], ['a\\b.dll', /backslash/], ['ab:c', /colon/], ['bin/x.dll:stream', /colon/],
      ['con', /device/], ['bin/NUL.txt', /device/], ['com1.dll', /device/], ['lpt9', /device/], ['CONOUT$', /device/], ['a./b', /dot or a space/], ['a /b', /dot or a space/], ['bin/x.', /dot or a space/], ['./x', /"\."/], ['a//b', /empty name/], ['caf\u00e9.dll', /plain ASCII/], ['a\tb', /plain ASCII/], ['a|b', /character/], ['', /empty name/]] as const) {
      expect(archiveEntryProblem(name), name).toMatch(why);
    }
    for (const ok of ['llama-server.exe', 'licenses/', 'licenses/LICENSE-curl', 'a/b/c.dll', 'con-fig.txt', 'x..y.dll', 'CONSOLE.dll']) expect(archiveEntryProblem(ok), ok).toBeUndefined();
  });

  it('refuses an archive whole for too many entries, a case clash or a name listed twice', () => {
    expect(archiveListProblem(Array.from({ length: 5001 }, (_, i) => `f${i}.txt`), 'x.zip')).toMatch(/5,001 entries, more than the 5,000/);
    expect(archiveListProblem(['bin/', 'bin/A.dll', 'bin/a.dll'], 'x.zip')).toMatch(/"bin\/A\.dll" and "bin\/a\.dll" are the same name but for case/);
    expect(archiveListProblem(['a.dll', 'a.dll'], 'x.zip')).toMatch(/lists "a\.dll" twice/);
    expect(archiveListProblem([], 'x.zip')).toMatch(/lists no entry/);
    expect(archiveListProblem(['ok.dll', '../bad.dll'], 'x.zip')).toMatch(/^x\.zip is refused whole: "\.\.\/bad\.dll" climbs out/);
    expect(archiveListProblem(['bin/', 'bin/llama-server.exe'], 'x.zip')).toBeUndefined();
  });

  it('takes only plain tags as folder names, and says which engines are installable here', () => {
    for (const bad of ['../b1', 'b1/x', '.b1', 'b1.', 'b1..2', 'con', 'NUL', 'x'.repeat(65), '', 7]) expect(tagProblem(bad), String(bad)).toBeDefined();
    for (const ok of ['b7136', 'v1.2.3', 'release_2026-11-20']) expect(tagProblem(ok)).toBeUndefined();
    expect(windowsNameProblem('aux.txt')).toMatch(/device/);
    const cat = new LocalCatalog({ dataDir: tmp(), shipped: CATALOG }).report(null).catalog.engines;
    const of = (id: string) => installableOf(cat.find(e => e.id === id)!);
    expect(of(ID)).toEqual({ ok: true });
    expect(of('llama-test-cuda')).toEqual({ ok: true });
    expect(of('comfy-test')).toMatchObject({ ok: false, why: expect.stringMatching(/^Not installable here yet: its release file ComfyUI_windows_portable_nvidia\.7z is not a \.zip/) });
    expect(of('llama-test-winget')).toMatchObject({ ok: false, why: expect.stringMatching(/does not run winget/) });
    expect(of('ollama')).toMatchObject({ ok: false, why: expect.stringMatching(/opens its page and never downloads or bundles it/) });
    expect(installableOf({ container: { image: 'x/y:1', gpu: 'none', command: ['x'] } })).toMatchObject({ ok: false, why: expect.stringMatching(/^Not installable here yet: container engines/) });
  });
});

// ------------------------------------------------------------------------------------------------ the folder

describe('The engines folder', () => {
  it('refuses a relative path, a missing folder, a whole drive, a link, the data folder, the checkout, the library and system folders', () => {
    const checkout = path.join(tmp(), 'checkout');
    const { root, data, folder, lib, engines } = setup({ folder: false, repoRoot: checkout });
    const bad = (p: unknown, why: RegExp) => expect(engines.folderProblem(p), String(p)).toMatch(why);
    bad('engines', /not a folder on this PC by its full path/);
    bad(path.join(root, 'nope'), /not a folder that exists/);
    bad(`${path.parse(root).root}`, /whole drive/);
    fs.mkdirSync(path.join(data, 'x'), { recursive: true });
    bad(path.join(data, 'x'), /data folder/);
    bad(root, /data folder/);
    const lp = path.join(root, 'models'); fs.mkdirSync(path.join(lp, 'inner'), { recursive: true }); lib.addFolder(lp);
    bad(path.join(lp, 'inner'), /inside the model library folder/);
    const around = path.join(tmp(), 'around'), held = path.join(around, 'models');
    fs.mkdirSync(held, { recursive: true }); lib.addFolder(held);
    bad(around, /holds the model library folder/);
    fs.mkdirSync(path.join(checkout, 'engines'), { recursive: true });
    bad(path.join(checkout, 'engines'), /inside the Lattice Aspect checkout/);
    if (onWindows) {
      const target = path.join(tmp(), 'real'); fs.mkdirSync(target);
      const link = path.join(root, 'link'); fs.symlinkSync(target, link, 'junction');
      bad(link, /is a link/);
    }
    expect(engines.folderProblem(folder)).toBeUndefined();
    expect(() => engines.setFolder('relative')).toThrow(/full path/);
    expect(engines.setFolder(folder)).toEqual({ folder });
    expect(JSON.parse(fs.readFileSync(path.join(data, 'local-engines', 'engines.json'), 'utf8'))).toEqual({ version: 1, folder, installs: [] });
  });

  it('refuses the Windows, Program Files and ProgramData trees by their variables', () => {
    const sys = tmp(), pf = tmp();
    const { engines } = setup({ folder: false, env: { ...process.env, SystemRoot: sys, ProgramFiles: pf, PATH: '' } });
    fs.mkdirSync(path.join(sys, 'Engines')); fs.mkdirSync(path.join(pf, 'Engines'));
    expect(engines.folderProblem(path.join(sys, 'Engines'))).toMatch(/system folder/);
    expect(engines.folderProblem(path.join(pf, 'Engines'))).toMatch(/system folder/);
  });
});

// ------------------------------------------------------------------------------------------------ installs end to end

describe.runIf(onWindows)('Installing a build', () => {
  it('installs: reads the release, downloads through the model manager with its SHA-256, unpacks with tar, records it, deletes the zips, and offers it as a program', async () => {
    const s = await github({ [VULKAN_ZIP]: { body: BUILD } });
    const { folder, data, engines, downloads, lib } = setup({ base: s.base });
    const check = await engines.check(ID);
    expect(check).toMatchObject({ engine: ID, tag: TAG, prerelease: true, installed: false, update: null, assets: [{ name: VULKAN_ZIP, bytes: BUILD.length }], room: { downloadBytes: BUILD.length, unpackEstimateBytes: BUILD.length * 4, neededBytes: BUILD.length * 5, freeBytes: DRIVE.freeBytes, enough: true } });
    expect(s.downloads()).toHaveLength(0);
    const started = engines.install(ID, TAG);
    expect(started).toMatchObject({ state: 'running', step: 'release', engine: ID });
    await engines.settled();
    const v = engines.installView()!;
    const dir = path.join(folder, ID, TAG);
    expect(v).toMatchObject({ state: 'done', tag: TAG, dir, detail: expect.stringMatching(/is installed in .*: 5 files, .*Nothing was run\.$/) });
    expect(v.steps.map(x => x.state)).toEqual(['done', 'done', 'done', 'done', 'done']);
    expect(v.files).toEqual([{ name: VULKAN_ZIP, bytes: BUILD.length, state: 'done', detail: 'Downloaded and verified.' }]);
    expect(fs.readFileSync(path.join(dir, 'llama-server.exe'), 'utf8')).toBe('MZ a stand-in program, never run');
    expect(fs.readdirSync(dir).sort()).toEqual(['LICENSE', 'ggml-base.dll', 'ggml-vulkan.dll', 'licenses', 'llama-server.exe']);
    // the downloads went, no unpack folder is left, nothing was written beside the engines folder's own folders
    expect(fs.readdirSync(downloads)).toEqual([]);
    expect(unpackDirs(folder)).toEqual([]);
    expect(fs.readdirSync(folder).sort()).toEqual(['.downloads', ID]);
    // the address was built from the repository, the tag and the name, followed through GitHub's redirect, with no sign-in
    expect(s.seen.map(x => x.path)).toEqual([`/repos/${REPO}/releases`, `/repos/${REPO}/releases`, `/${REPO}/releases/download/${TAG}/${VULKAN_ZIP}`, `/storage/${VULKAN_ZIP}`]);
    expect(s.seen.some(x => x.auth || x.cookie)).toBe(false);
    // recorded, with the asset's SHA-256
    const file = JSON.parse(fs.readFileSync(path.join(data, 'local-engines', 'engines.json'), 'utf8'));
    expect(file).toMatchObject({ version: 1, folder, installs: [{ engine: ID, kind: 'llama-cpp', route: 'vulkan', tag: TAG, dir, binary: path.join(dir, 'llama-server.exe'), binarySha256: sha(Buffer.from('MZ a stand-in program, never run')), files: 5, assets: [{ name: VULKAN_ZIP, sha256: sha(BUILD) }] }] });
    // offered as a program, labelled, and taken by the profiles' own check (the backend's own binary name)
    const programs = engines.managedPrograms();
    expect(programs).toEqual([{ kind: 'llama-cpp', path: path.join(dir, 'llama-server.exe'), label: `llama.cpp ${TAG} (Vulkan), installed by Lattice Aspect` }]);
    expect(executableProblem(BACKENDS.find(b => b.kind === 'llama-cpp')!, programs[0]!.path)).toBeUndefined();
    const detector = new BackendDetector({ platform: 'linux', fetch: (async () => { throw new Error('refused'); }) as typeof fetch, run: async () => ({ ok: false, code: null, stdout: '', stderr: '', timedOut: false }), managed: () => engines.managedPrograms(), probeMs: 50 });
    const report = await detector.check();
    expect(report.backends.find(b => b.kind === 'llama-cpp')).toMatchObject({ installed: true, managed: [{ path: path.join(dir, 'llama-server.exe'), label: `llama.cpp ${TAG} (Vulkan), installed by Lattice Aspect` }] });
    // the check now says it is installed; the Models download is not the engine's file; the transfer is free again
    expect((await engines.report()).engines.find(e => e.id === ID)).toMatchObject({ installs: [{ tag: TAG }], check: { installed: true, update: false } });
    expect(lib.download()).toBeNull();
    lib.releaseTransfer(lib.reserveTransfer('free again'));
    // the same tag again is refused before anything is downloaded
    const asked = s.downloads().length;
    engines.install(ID, TAG);
    await engines.settled();
    expect(engines.installView()).toMatchObject({ state: 'failed', step: 'release', detail: expect.stringMatching(/b7136 is already installed in /) });
    expect(s.downloads()).toHaveLength(asked);
  }, 30_000);

  it('chooses the newest build that holds the files: never the newer "latest" v1.0.0 with one text file, a draft or a release with a bad address', async () => {
    const latest = (base: string) => ({ tag_name: 'v1.0.0', published_at: '2026-11-22T09:00:00Z', draft: false, prerelease: false, assets: [{ name: 'nightly-tag.txt', size: 6, digest: `sha256:${'d'.repeat(64)}`, browser_download_url: `${base}/${REPO}/releases/download/v1.0.0/nightly-tag.txt` }] });
    const draft = (base: string) => ({ tag_name: 'b7140', published_at: '2026-11-22T10:00:00Z', draft: true, prerelease: true, assets: [{ name: 'llama-b7140-bin-win-vulkan-x64.zip', size: BUILD.length, digest: `sha256:${sha(BUILD)}`, browser_download_url: `${base}/${REPO}/releases/download/b7140/llama-b7140-bin-win-vulkan-x64.zip` }] });
    const tampered = { tag_name: 'b7139', published_at: '2026-11-22T08:00:00Z', draft: false, prerelease: true, assets: [{ name: 'llama-b7139-bin-win-vulkan-x64.zip', size: BUILD.length, digest: `sha256:${sha(BUILD)}`, browser_download_url: 'https://evil.example/llama-b7139-bin-win-vulkan-x64.zip' }] };
    const s = await github({ [VULKAN_ZIP]: { body: BUILD } }, TAG, [draft, latest, tampered]);
    const { folder, engines } = setup({ base: s.base });
    expect(await engines.check(ID)).toMatchObject({ tag: TAG, prerelease: true, assets: [{ name: VULKAN_ZIP }] });
    engines.install(ID, TAG);
    await engines.settled();
    expect(engines.installView()).toMatchObject({ state: 'done', tag: TAG, steps: [expect.objectContaining({ detail: expect.stringMatching(/^b7136, published 2026-11-20 \(GitHub marks it a prerelease\): 1 file/) }), expect.anything(), expect.anything(), expect.anything(), expect.anything()] });
    expect(fs.readdirSync(path.join(folder, ID))).toEqual([TAG]);
    expect(s.downloads().map(x => x.path)).toEqual([`/storage/${VULKAN_ZIP}`]);
    // none of them holds the files: the install says so, with the newest one's tag and what it holds, and fetches nothing
    const none = await github({ 'other.zip': { body: BUILD } }, TAG, [latest]);
    const t = setup({ base: none.base });
    t.engines.install(ID, TAG);
    await t.engines.settled();
    expect(t.engines.installView()).toMatchObject({ state: 'failed', step: 'release', detail: expect.stringMatching(/None of the 2 newest releases of ggml-org\/llama\.cpp holds llama-<tag>-bin-win-vulkan-x64\.zip, each with its SHA-256\. The newest, v1\.0\.0, holds nightly-tag\.txt\./) });
    expect(none.downloads()).toHaveLength(0);
  }, 30_000);

  it('installs a build with its CUDA runtime beside it, and refuses two archives that hold the same file', async () => {
    const cuda = zip([['llama-server.exe', 'MZ'], ['ggml-cuda.dll', 'MZ'], ['LICENSE', 'MIT']]), cudart = zip([['cudart64_13.dll', 'MZ'], ['cublas64_13.dll', 'MZ']]);
    const s = await github({ [CUDA_ZIP]: { body: cuda }, [CUDART]: { body: cudart } });
    const { folder, engines } = setup({ base: s.base });
    engines.install('llama-test-cuda', TAG);
    await engines.settled();
    expect(engines.installView()).toMatchObject({ state: 'done' });
    expect(fs.readdirSync(path.join(folder, 'llama-test-cuda', TAG)).sort()).toEqual(['LICENSE', 'cublas64_13.dll', 'cudart64_13.dll', 'ggml-cuda.dll', 'llama-server.exe']);
    const clash = await github({ [CUDA_ZIP]: { body: cuda }, [CUDART]: { body: zip([['cudart64_13.dll', 'MZ'], ['license', 'other']]) } });
    const t = setup({ base: clash.base });
    t.engines.install('llama-test-cuda', TAG);
    await t.engines.settled();
    expect(t.engines.installView()).toMatchObject({ state: 'failed', step: 'unpack', detail: expect.stringMatching(/both hold license, and one would be written over the other/) });
    expect(fs.existsSync(path.join(t.folder, 'llama-test-cuda'))).toBe(false);
  }, 30_000);

  it('a wrong checksum: the download is deleted by the download\'s own rule, and nothing is installed', async () => {
    const s = await github({ [VULKAN_ZIP]: { body: BUILD, digest: 'c'.repeat(64) } });
    const { folder, engines, downloads } = setup({ base: s.base });
    engines.install(ID, TAG);
    await engines.settled();
    expect(engines.installView()).toMatchObject({ state: 'failed', step: 'download', detail: expect.stringMatching(/^Failed at "download": llama-b7136-bin-win-vulkan-x64\.zip: This isn’t the file that was published \(expected checksum c{64}, got [0-9a-f]{64}\)\. The download was deleted/) });
    expect(fs.readdirSync(downloads)).toEqual([]);
    expect(fs.existsSync(path.join(folder, ID))).toBe(false);
  }, 30_000);

  it('refuses archives with "..", an absolute path, a case clash or too many entries, whole, and deletes them', async () => {
    const cases: Array<[string, Buffer, RegExp]> = [
      ['dot-dot', zip([['llama-server.exe', 'MZ'], ['../evil.dll', 'x']]), /"\.\.\/evil\.dll" climbs out with "\.\."/],
      ['absolute', zip([['llama-server.exe', 'MZ'], ['/evil.dll', 'x']]), /"\/evil\.dll" is an absolute path/],
      ['case', zip([['llama-server.exe', 'MZ'], ['ggml.dll', 'a'], ['GGML.dll', 'b']]), /"ggml\.dll" and "GGML\.dll" are the same name but for case/],
      ['many', zip([['llama-server.exe', 'MZ'], ...Array.from({ length: 5000 }, (_, i) => [`f/${i}.txt`, ''] as [string, string])]), /5,001 entries, more than the 5,000/],
    ];
    for (const [label, body, why] of cases) {
      const s = await github({ [VULKAN_ZIP]: { body } });
      const { folder, engines, downloads, root } = setup({ base: s.base });
      engines.install(ID, TAG);
      await engines.settled();
      const v = engines.installView()!;
      expect(v, label).toMatchObject({ state: 'failed', step: 'unpack' });
      expect(v.detail, label).toMatch(why);
      expect(v.detail, label).toMatch(/is refused whole/);
      expect(fs.readdirSync(downloads), label).toEqual([]);
      expect(unpackDirs(folder), label).toEqual([]);
      expect(fs.existsSync(path.join(folder, ID)), label).toBe(false);
      // nothing landed beside the engines folder either
      expect(fs.readdirSync(root).sort(), label).toEqual(['data', 'engines']);
      expect(fs.existsSync(path.join(path.dirname(folder), 'evil.dll')), label).toBe(false);
    }
  }, 60_000);

  it('refuses an archive without the binary, and one with it twice', async () => {
    for (const [body, why] of [[zip([['ggml.dll', 'x'], ['deep/a/b/c/llama-server.exe', 'MZ']]), /No llama-server\.exe was found in what was unpacked \(at most 2 folders deep\)/], [zip([['a/llama-server.exe', 'MZ'], ['b/llama-server.exe', 'MZ']]), /llama-server\.exe was found 2 times/]] as const) {
      const s = await github({ [VULKAN_ZIP]: { body } });
      const { folder, engines } = setup({ base: s.base });
      engines.install(ID, TAG);
      await engines.settled();
      expect(engines.installView()).toMatchObject({ state: 'failed', step: 'check', detail: expect.stringMatching(why) });
      expect(engines.installView()!.detail).toMatch(/Nothing is installed, and the downloads were deleted\.$/);
      expect(unpackDirs(folder)).toEqual([]);
      expect(fs.existsSync(path.join(folder, ID))).toBe(false);
    }
  }, 30_000);

  it('refuses a link found in what was unpacked, removes the unpack folder and never touches where the link points', async () => {
    const victim = tmp();
    fs.writeFileSync(path.join(victim, 'keep.txt'), 'keep');
    const run: UnpackRun = async (file, args, ms, signal) => {
      const r = await defaultUnpackRun(file, args, ms, signal);
      if (args[0] === '-x') fs.symlinkSync(victim, path.join(args[args.length - 1]!, 'escape'), 'junction');
      return r;
    };
    const s = await github({ [VULKAN_ZIP]: { body: BUILD } });
    const { folder, engines } = setup({ base: s.base, run });
    engines.install(ID, TAG);
    await engines.settled();
    expect(engines.installView()).toMatchObject({ state: 'failed', step: 'check', detail: expect.stringMatching(/escape is a link or a reparse point/) });
    expect(unpackDirs(folder)).toEqual([]);
    expect(fs.readFileSync(path.join(victim, 'keep.txt'), 'utf8')).toBe('keep');
  }, 30_000);

  it('refuses without room, and onto a folder that already exists, before anything is downloaded', async () => {
    const s = await github({ [VULKAN_ZIP]: { body: BUILD } });
    const short = setup({ base: s.base, drive: () => ({ freeBytes: 1000, totalBytes: GIB }) });
    expect((await short.engines.check(ID)).room).toMatchObject({ enough: false, freeBytes: 1000 });
    short.engines.install(ID, TAG);
    await short.engines.settled();
    expect(short.engines.installView()).toMatchObject({ state: 'failed', step: 'release', detail: expect.stringMatching(/Not enough room: the install needs about .* to download and an estimated .* to unpack\), and the drive has 1,000 bytes free/) });
    const there = setup({ base: s.base });
    fs.mkdirSync(path.join(there.folder, ID, TAG), { recursive: true });
    fs.writeFileSync(path.join(there.folder, ID, TAG, 'mine.txt'), 'mine');
    there.engines.install(ID, TAG);
    await there.engines.settled();
    expect(there.engines.installView()).toMatchObject({ state: 'failed', step: 'release', detail: expect.stringMatching(/already exists, and Lattice Aspect has no record of putting it there; nothing is put over it/) });
    expect(fs.readFileSync(path.join(there.folder, ID, TAG, 'mine.txt'), 'utf8')).toBe('mine');
    expect(s.downloads()).toHaveLength(0);
  }, 30_000);

  it('cancel during the download deletes the part; cancel during the unpack removes the unpack folder and keeps the whole zip; the next Install checks the kept file again', async () => {
    const s = await github({ [VULKAN_ZIP]: { body: BIG_BUILD, slowMs: 30 } });
    let unpacking = false, holdUnpack = true;
    const run: UnpackRun = async (file, args, ms, signal) => {
      if (args[0] !== '-x' || !holdUnpack) return defaultUnpackRun(file, args, ms, signal);
      unpacking = true;
      await new Promise<void>(r => { if (signal?.aborted) r(); else signal?.addEventListener('abort', () => r(), { once: true }); });
      return { ok: false, code: 1, stdout: '', stderr: 'ended', timedOut: false };
    };
    const { folder, engines, downloads, data } = setup({ base: s.base, run });
    engines.install(ID, TAG);
    await until(() => (engines.installView()?.download?.receivedBytes ?? 0) > 2048);
    const cancelled = await engines.cancel();
    expect(cancelled).toMatchObject({ state: 'cancelled', step: 'download', detail: 'Cancelled at "download". Nothing is installed.' });
    // an engine's file is never resumed: its part is gone, and the next Install downloads it whole
    expect(fs.readdirSync(downloads)).toEqual([]);
    await expect(engines.cancel()).rejects.toMatchObject({ code: 'CONFLICT' });
    // again: it downloads the file whole (no range asked), then is cancelled while tar runs
    engines.install(ID, TAG);
    await until(() => unpacking, 20_000);
    expect(unpackDirs(folder)).toHaveLength(1);
    expect(s.downloads().at(-1)!.range).toBeUndefined();
    await engines.cancel();
    expect(engines.installView()).toMatchObject({ state: 'cancelled', step: 'unpack' });
    expect(engines.installView()!.steps.find(x => x.step === 'unpack')!.state).toBe('stopped');
    expect(unpackDirs(folder)).toEqual([]);
    expect(fs.readdirSync(downloads)).toEqual([VULKAN_ZIP]);
    expect(fs.existsSync(path.join(folder, ID))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(data, 'local-engines', 'engines.json'), 'utf8')).installs).toEqual([]);
    // the next Install uses the kept file once its SHA-256 matches the release, and asks for nothing more
    holdUnpack = false;
    const asked = s.downloads().length;
    engines.install(ID, TAG);
    await engines.settled();
    expect(engines.installView()).toMatchObject({ state: 'done', files: [{ state: 'reused', detail: 'Downloaded before; its SHA-256 matches the release.' }] });
    expect(s.downloads()).toHaveLength(asked);
  }, 60_000);

  it('nothing starts while paused; an install in flight stops at the pause, deletes its part, installs nothing and does not restart', async () => {
    let held: string | undefined;
    const s = await github({ [VULKAN_ZIP]: { body: BIG_BUILD, slowMs: 30 } });
    const pause = { holding: () => held };
    const { folder, engines, downloads } = setup({ base: s.base, pause });
    held = 'Lattice Aspect is paused (holding new work).';
    expect(() => engines.install(ID, TAG)).toThrow(/paused.*The install was not started/);
    await expect(engines.check(ID)).rejects.toMatchObject({ code: 'PAUSED' });
    expect(() => engines.setFolder(folder)).toThrow(/paused/);
    expect(s.seen).toHaveLength(0);
    held = undefined;
    engines.install(ID, TAG);
    await until(() => (engines.installView()?.download?.receivedBytes ?? 0) > 0);
    held = 'Lattice Aspect is paused (draining).';
    await engines.settled();
    expect(engines.installView()).toMatchObject({ state: 'stopped', detail: 'Stopped because Lattice Aspect is paused, at "download". Nothing is installed. It does not start again by itself.' });
    expect(fs.readdirSync(downloads)).toEqual([]);
    held = undefined;
    const asked = s.seen.length;
    await new Promise(r => setTimeout(r, 400));
    expect(engines.installView()!.state).toBe('stopped');
    expect(s.seen.length).toBe(asked);
    expect(fs.existsSync(path.join(folder, ID))).toBe(false);
  }, 30_000);

  it('one transfer at a time: no install beside a model download or a set, and no download, set or second install beside an install', async () => {
    const REV = 'e'.repeat(40), slow = { body: Buffer.alloc(200_000, 7), slowMs: 30 };
    const s = await github({ [VULKAN_ZIP]: { body: BIG_BUILD, slowMs: 30 }, 'model.gguf': slow, 'set.gguf': slow });
    const { engines, lib, root } = setup({ base: s.base, hubBase: s.base });
    const models = path.join(root, 'models'); fs.mkdirSync(models); lib.addFolder(models);
    await lib.startDownload({ url: `${s.base}/storage/model.gguf`, folder: models });
    expect(() => engines.install(ID, TAG)).toThrow(/model\.gguf is downloading in Models\. One transfer at a time/);
    await lib.cancelDownload();
    await lib.startSet({ repo: 'someone/tiny-GGUF', revision: REV, folder: models, files: [{ path: 'set.gguf', bytes: slow.body.length, sha256: sha(slow.body) }] });
    expect(() => engines.install(ID, TAG)).toThrow(/A set from someone\/tiny-GGUF is downloading in Models\. One transfer at a time/);
    await lib.cancelSet();
    // and the reverse: an install holds the transfer from its first step to its last
    engines.install(ID, TAG);
    expect(() => engines.install(ID, TAG)).toThrow(/An install is already running/);
    await expect(lib.startDownload({ url: `${s.base}/storage/model.gguf`, folder: models, fileName: 'other.gguf' })).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/^An engine install is running \(llama\.cpp server \(llama-test-vulkan\)\)\. One transfer at a time.*The download was not started\.$/) });
    await expect(lib.startSet({ repo: 'someone/tiny-GGUF', revision: REV, folder: models, files: [{ path: 'set.gguf', bytes: slow.body.length, sha256: sha(slow.body) }] })).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/An engine install is running.*The set was not started\.$/) });
    // its file is not the Models download, its Cancel is the install's, and Pause everything lists the install
    await until(() => (engines.installView()?.download?.receivedBytes ?? 0) > 0);
    expect(lib.download()).toBeNull();
    await expect(lib.cancelDownload()).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/part of the install of .*cancel the install on the Engines tab/) });
    expect(lib.pauseSource().work()).toEqual([]);
    expect(engines.pauseSource().work()).toEqual([expect.objectContaining({ title: expect.stringMatching(/^Engine install: llama\.cpp server \(llama-test-vulkan\) b7136 \(download\)$/), cooperative: true })]);
    await engines.cancel();
    await lib.startDownload({ url: `${s.base}/storage/model.gguf`, folder: models, fileName: 'after.gguf' });
    await lib.cancelDownload();
  }, 60_000);

  it('a file\'s bytes never go through fetch (2026-11-22, server/local/transfer.ts): an install and a set finish with fetch refusing every file address', async () => {
    const REV = 'e'.repeat(40), file = Buffer.alloc(50_000, 3);
    const s = await github({ [VULKAN_ZIP]: { body: BUILD }, 'set.gguf': { body: file } });
    const { engines, lib, root } = setup({ base: s.base, hubBase: s.base });
    const models = path.join(root, 'models'); fs.mkdirSync(models); lib.addFolder(models);
    // fetch at 7.5 MB/s where node:https reached 102.6 MB/s on the owner's line: the release list may use it, a file never
    const real = globalThis.fetch, refused: string[] = [];
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (/\/(releases\/download|storage|resolve)\//.test(new URL(url).pathname)) { refused.push(url); return Promise.reject(new Error('a download went through fetch')); }
      return real(input, init);
    }) as typeof fetch;
    try {
      engines.install(ID, TAG);
      await engines.settled();
      expect(engines.installView()).toMatchObject({ state: 'done', files: [{ name: VULKAN_ZIP, state: 'done', detail: 'Downloaded and verified.' }] });
      await lib.startSet({ repo: 'someone/tiny-GGUF', revision: REV, folder: models, files: [{ path: 'set.gguf', bytes: file.length, sha256: sha(file) }] });
      await lib.settledSet();
      expect(lib.setView()).toMatchObject({ state: 'done', files: [{ path: 'set.gguf', state: 'done', detail: 'Saved and verified.' }] });
    } finally { globalThis.fetch = real; }
    expect(refused).toEqual([]);
    expect(s.downloads().map(x => x.path)).toEqual([`/storage/${VULKAN_ZIP}`, '/storage/set.gguf']);
  }, 60_000);
});

// ------------------------------------------------------------------------------------------------ the review's fixes

describe.runIf(onWindows)('The review of the install path', () => {
  it('1a and 2: refuses before unpacking an archive whose declared sizes pass 8 GiB, or the drive\'s room, and one with a link entry', async () => {
    const GB3 = 3 * GIB;
    const bomb = zip([['llama-server.exe', 'MZ'], ['a.bin', 'x'], ['b.bin', 'x'], ['c.bin', 'x']], { declared: { 'a.bin': GB3, 'b.bin': GB3, 'c.bin': GB3 } });
    const s = await github({ [VULKAN_ZIP]: { body: bomb } });
    const runs: string[][] = [];
    const run: UnpackRun = async (file, args, ms, signal) => { runs.push(args); return defaultUnpackRun(file, args, ms, signal); };
    const t = setup({ base: s.base, run });
    t.engines.install(ID, TAG);
    await t.engines.settled();
    expect(t.engines.installView()).toMatchObject({ state: 'failed', step: 'unpack', detail: expect.stringMatching(/The archives declare 9\.00 GiB unpacked, more than the 8\.00 GiB an engine install takes\. They were deleted; nothing was unpacked\./) });
    expect(runs.some(a => a[0] === '-x')).toBe(false);
    expect(fs.readdirSync(t.downloads)).toEqual([]);
    expect(unpackDirs(t.folder)).toEqual([]);
    // within the cap but more than the drive holds less the reserve: refused, the archive kept
    const big = zip([['llama-server.exe', 'MZ'], ['a.bin', 'x']], { declared: { 'a.bin': 2 * GIB } });
    const s2 = await github({ [VULKAN_ZIP]: { body: big } });
    // the first look at the drive is the install's room estimate; from the second on (the declared sizes' check) 2 GiB free
    let looks = 0;
    const u = setup({ base: s2.base, drive: () => ({ freeBytes: ++looks > 1 ? 2 * GIB : DRIVE.freeBytes, totalBytes: DRIVE.totalBytes }) });
    u.engines.install(ID, TAG);
    await u.engines.settled();
    expect(u.engines.installView()).toMatchObject({ state: 'failed', detail: expect.stringMatching(/Not enough room to unpack: the archives declare 2\.00 GiB, and the drive has 2\.00 GiB free \(1\.00 GiB is kept spare\)\. Nothing was unpacked\./) });
    // a link entry: refused whole by the detailed listing
    const linked = zip([['llama-server.exe', 'MZ'], ['evil', 'C:/Windows/System32']], { links: ['evil'] });
    const s3 = await github({ [VULKAN_ZIP]: { body: linked } });
    const v = setup({ base: s3.base });
    v.engines.install(ID, TAG);
    await v.engines.settled();
    expect(v.engines.installView()).toMatchObject({ state: 'failed', step: 'unpack', detail: expect.stringMatching(/is refused whole: "evil" is a link, and an engine install holds plain files and folders only\. It was deleted\./) });
    expect(fs.existsSync(path.join(v.folder, ID))).toBe(false);
  }, 30_000);

  it('1b: a drive that fills while tar writes ends tar, and the unpack folder goes once tar has exited', async () => {
    let filling = false;
    const run: UnpackRun = async (file, args, ms, signal) => {
      if (args[0] !== '-x') return defaultUnpackRun(file, args, ms, signal);
      filling = true;
      await new Promise<void>(r => { if (signal?.aborted) r(); else signal?.addEventListener('abort', () => r(), { once: true }); });
      return { ok: false, code: 1, stdout: '', stderr: 'ended', timedOut: false };
    };
    const s = await github({ [VULKAN_ZIP]: { body: BUILD } });
    const t = setup({ base: s.base, run, diskPollMs: 30, drive: () => ({ freeBytes: filling ? 512 * 1024 ** 2 : DRIVE.freeBytes, totalBytes: DRIVE.totalBytes }) });
    t.engines.install(ID, TAG);
    await t.engines.settled();
    expect(t.engines.installView()).toMatchObject({ state: 'failed', step: 'unpack', detail: expect.stringMatching(/Unpacking llama-b7136-bin-win-vulkan-x64\.zip was stopped: the drive fell below the 1\.00 GiB kept spare while it unpacked\. tar has ended, and the unpack folder is removed\./) });
    expect(unpackDirs(t.folder)).toEqual([]);
    // and more than 8 GiB gone since the unpack began
    filling = false;
    let used = 0;
    const s2 = await github({ [VULKAN_ZIP]: { body: BUILD } });
    const run2: UnpackRun = async (file, args, ms, signal) => { if (args[0] === '-x') used = 9 * GIB; return run(file, args, ms, signal); };
    const u = setup({ base: s2.base, run: run2, diskPollMs: 30, drive: () => ({ freeBytes: DRIVE.freeBytes - used, totalBytes: DRIVE.totalBytes }) });
    u.engines.install(ID, TAG);
    await u.engines.settled();
    expect(u.engines.installView()!.detail).toMatch(/was stopped: more than 8\.00 GiB of the drive was used while it unpacked/);
    expect(unpackDirs(u.folder)).toEqual([]);
  }, 30_000);

  it('4: an unpack whose exit cannot be confirmed leaves its folder and says so; the next install deletes such folders (plain folders only)', async () => {
    const run: UnpackRun = async (file, args, ms, signal) => (args[0] === '-x' ? { ok: false, code: null, stdout: '', stderr: 'CLI timed out.', timedOut: true } : defaultUnpackRun(file, args, ms, signal));
    const s = await github({ [VULKAN_ZIP]: { body: BUILD } });
    const t = setup({ base: s.base, run });
    t.engines.install(ID, TAG);
    await t.engines.settled();
    const left = unpackDirs(t.folder);
    expect(left).toHaveLength(1);
    expect(t.engines.installView()).toMatchObject({ state: 'failed', detail: expect.stringMatching(/its exit could not be confirmed, so the unpack folder .*\.unpack-[0-9a-f]+ is left as it is/) });
    // a stale plain folder and a junction named like one: the next install deletes the first and never touches the second
    const victim = tmp(); fs.writeFileSync(path.join(victim, 'keep.txt'), 'keep');
    fs.symlinkSync(victim, path.join(t.folder, '.unpack-linked'), 'junction');
    fs.mkdirSync(path.join(t.folder, '.unpack-old')); fs.writeFileSync(path.join(t.folder, '.unpack-old', 'x.dll'), 'x');
    const u = new LocalEngines({ dataDir: t.data, library: () => t.lib, catalog: () => new LocalCatalog({ dataDir: t.data, shipped: CATALOG }).report(null), releases: { apiBase: s.base, downloadBase: s.base }, drive: async () => DRIVE, downloadHosts: ['127.0.0.1'] });
    installers.push(u);
    u.install(ID, TAG);
    await u.settled();
    expect(u.installView()!.detail).toMatch(/is installed in /);
    expect(unpackDirs(t.folder).sort()).toEqual(['.unpack-linked']);
    expect(fs.readFileSync(path.join(victim, 'keep.txt'), 'utf8')).toBe('keep');
  }, 30_000);

  it('3: a tampered engines.json keeps only records that name a catalog-shaped id, a plain tag, their own folder and a program inside it', async () => {
    const { data, folder } = setup();
    const good = { engine: ID, name: 'x', kind: 'llama-cpp', route: 'vulkan', tag: 'b1', dir: path.join(folder, ID, 'b1'), binary: path.join(folder, ID, 'b1', 'llama-server.exe'), files: 1, bytes: 1, installedAt: '2026-11-22T00:00:00Z', assets: [] };
    const records = [good,
      { ...good, engine: '../x', dir: path.join(folder, '..', 'x', 'b1') }, { ...good, engine: 'con', dir: path.join(folder, 'con', 'b1') },
      { ...good, tag: 'b1/..' }, { ...good, tag: 'b2', dir: path.join(folder, 'elsewhere') },
      { ...good, tag: 'b3', dir: path.join(folder, ID, 'b3'), binary: path.join(folder, 'outside.exe') }, { ...good, tag: 'b4', dir: path.join(folder, ID, 'b4'), binary: path.join(folder, ID, 'b4', 'x.exe'), binarySha256: 'not hex' }];
    fs.writeFileSync(path.join(data, 'local-engines', 'engines.json'), JSON.stringify({ version: 1, folder, installs: records }));
    const e = new LocalEngines({ dataDir: data, library: () => undefined, catalog: () => new LocalCatalog({ dataDir: data, shipped: CATALOG }).report(null) });
    const r = await e.report();
    expect(r.engines.find(x => x.id === ID)!.installs.map(i => i.tag)).toEqual(['b1']);
    expect(r.problems.filter(p => /a recorded build was left out/.test(p)).map(p => /\(([^)]*)\)/.exec(p)![1])).toEqual([
      'its engine id is not an engine id the catalog takes', 'its engine id is a name Windows keeps for a device (con', 'its tag is not a plain release tag',
      `its folder is not ${path.join(folder, ID, 'b2')}`, 'its program is not inside its folder', 'its program\'s checksum is not a SHA-256',
    ]);
  });

  it('5a: never resumes: a planted part that is a second link, or a kept file that is one, refuses the install and is left alone', async () => {
    const s = await github({ [VULKAN_ZIP]: { body: BUILD } });
    const t = setup({ base: s.base });
    fs.mkdirSync(t.downloads);
    const other = path.join(t.root, 'other.bin'); fs.writeFileSync(other, 'not ours');
    fs.linkSync(other, path.join(t.downloads, `${VULKAN_ZIP}.part`));
    t.engines.install(ID, TAG);
    await t.engines.settled();
    expect(t.engines.installView()).toMatchObject({ state: 'failed', step: 'download', detail: expect.stringMatching(/\.part is not a plain file Lattice Aspect can delete; it is left alone/) });
    expect(fs.readFileSync(other, 'utf8')).toBe('not ours');
    expect(s.downloads()).toHaveLength(0);
    fs.unlinkSync(path.join(t.downloads, `${VULKAN_ZIP}.part`));
    fs.linkSync(other, path.join(t.downloads, VULKAN_ZIP));
    t.engines.install(ID, TAG);
    await t.engines.settled();
    expect(t.engines.installView()!.detail).toMatch(/is not a plain file with a single link; it is left alone/);
    expect(fs.readFileSync(other, 'utf8')).toBe('not ours');
    // a symbolic link, where Windows lets this account make one
    fs.unlinkSync(path.join(t.downloads, VULKAN_ZIP));
    try { fs.symlinkSync(other, path.join(t.downloads, `${VULKAN_ZIP}.part.json`), 'file'); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'EPERM') return; throw error; }
    t.engines.install(ID, TAG);
    await t.engines.settled();
    expect(t.engines.installView()!.detail).toMatch(/\.part\.json is not a plain file Lattice Aspect can delete/);
    expect(fs.readFileSync(other, 'utf8')).toBe('not ours');
  }, 30_000);

  it('5b: a launch profile\'s Start refuses a recorded build\'s program that changed, and starts it unchanged (the stand-in server)', async () => {
    const s = await github({ [VULKAN_ZIP]: { body: BUILD } });
    const t = setup({ base: s.base });
    t.engines.install(ID, TAG);
    await t.engines.settled();
    const binary = path.join(t.folder, ID, TAG, 'llama-server.exe');
    const model = path.join(t.root, 'm.gguf'); fs.writeFileSync(model, Buffer.alloc(1024));
    const lp = new LaunchProfiles({ dataDir: t.data, spawn: standinSpawn(), pollMs: 100, graceMs: 500, programCheck: (exe) => t.engines.programProblem(exe) });
    const v = await lp.create({ name: 'Built here', backend: 'llama-cpp', executable: binary, model, port: await freePort(), contextTokens: 8192, startTimeoutSec: 10, extraArgs: [] });
    const original = fs.readFileSync(binary);
    fs.writeFileSync(binary, 'MZ changed by someone else');
    await expect(lp.start(v.profile.id)).rejects.toMatchObject({ code: 'BAD_REQUEST', message: `The program at ${binary} is not the file Lattice Aspect installed. Remove the build and install it again.` });
    expect(lp.get(v.profile.id).state).toBe('stopped');
    fs.writeFileSync(binary, original);
    await lp.start(v.profile.id);
    await lp.settled(v.profile.id);
    expect(lp.get(v.profile.id).state).toBe('running');
    await lp.stop(v.profile.id);
    // a program that is not a recorded install is not this check's to judge
    expect(await t.engines.programProblem(path.join(t.root, 'llama-server.exe'))).toBeUndefined();
    // the profile form's two reads run the same program: the same check comes first, and a changed build is never run
    const ran: string[][] = [];
    const reader = new CapabilityReader({ run: async (_f, args) => { ran.push(args); return { ok: true, code: 0, stdout: args[0] === '--help' ? ['-h,    --help    print usage and exit', '--alias STRING   set alias'].join('\n') : '  Vulkan0: Card (1024 MiB, 512 MiB free)', stderr: '', timedOut: false }; }, programCheck: (exe) => t.engines.programProblem(exe) });
    fs.writeFileSync(binary, 'MZ changed again');
    await expect(reader.readCapabilities(binary)).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringMatching(/is not the file Lattice Aspect installed/) });
    await expect(reader.listDevices(binary)).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringMatching(/is not the file Lattice Aspect installed/) });
    expect(ran).toEqual([]);
    fs.writeFileSync(binary, original);
    expect(await reader.readCapabilities(binary)).toMatchObject({ capabilities: { flags: expect.arrayContaining(['--help', '--alias']) } });
    expect(await reader.listDevices(binary)).toMatchObject({ devices: [{ id: 'Vulkan0' }] });
    expect(ran).toEqual([['--help'], ['--list-devices']]);
  }, 30_000);

  it('6: an engine\'s file sent on to a host that is not GitHub\'s is refused, and nothing of it is written', async () => {
    const s = await github({ [VULKAN_ZIP]: { body: BUILD } }, TAG, [], 'localhost');
    const t = setup({ base: s.base });
    t.engines.install(ID, TAG);
    await t.engines.settled();
    expect(t.engines.installView()).toMatchObject({ state: 'failed', step: 'download', detail: expect.stringMatching(/sent the download on to http:\/\/localhost:\d+\/storage\/llama-b7136-bin-win-vulkan-x64\.zip, which is not one of GitHub's hosts for release files \(127\.0\.0\.1\)/) });
    expect(s.downloads()).toHaveLength(0);
    expect(fs.readdirSync(t.downloads)).toEqual([]);
  }, 30_000);

  it('7: a release file named as Windows treats specially (CON.zip) is refused, catalog side and release side, before any file is opened', async () => {
    expect(installableOf({ native: { route: 'vulkan', binary: 'llama-server.exe', source: { kind: 'github-release', repo: REPO, asset: 'CON.zip' } } })).toMatchObject({ ok: false, why: expect.stringMatching(/CON\.zip is a name Windows treats specially/) });
    expect(installableOf({ native: { route: 'vulkan', binary: 'llama-server.exe', source: { kind: 'github-release', repo: REPO, asset: 'llama-{tag}.zip', extraAssets: ['nul.zip'] } } })).toMatchObject({ ok: false });
  });

  it('8: a build published between Check and Install refuses the install, asks to check again, and downloads nothing', async () => {
    const s = await github({ [VULKAN_ZIP]: { body: BUILD } });
    const t = setup({ base: s.base });
    expect(() => t.engines.install(ID, undefined)).toThrow(/Check for a newer build first/);
    t.engines.install(ID, 'b7000');
    await t.engines.settled();
    expect(t.engines.installView()).toMatchObject({ state: 'failed', step: 'release', detail: 'Failed at "read the release": A newer build was published since you checked: b7136. Check again. Nothing is installed.' });
    expect(s.downloads()).toHaveLength(0);
  }, 30_000);

  it('9: a UNC entry on PATH or in HIP_PATH is never looked at', async () => {
    const looked: string[] = [];
    const t = setup({ env: { PATH: '\\\\server\\share\\bin;//other/bin;\\\\?\\C:\\x;C:\\nowhere', HIP_PATH: '\\\\server\\hip' }, fileExists: (f) => { looked.push(f); return false; } });
    expect((await t.engines.report()).engines.find(e => e.id === 'llama-test-rocm')!.hipblas).toMatchObject({ found: false });
    expect(looked).toEqual(['C:\\nowhere\\hipblas.dll']);
  });

  it('11: a stop while the rename is tried again renames nothing, removes the unpack folder and records nothing', async () => {
    let tries = 0;
    const s = await github({ [VULKAN_ZIP]: { body: BUILD } });
    const t = setup({ base: s.base, rename: () => { tries += 1; throw Object.assign(new Error('held'), { code: 'EPERM' }); } });
    t.engines.install(ID, TAG);
    await until(() => tries > 0);
    await t.engines.cancel();
    expect(t.engines.installView()).toMatchObject({ state: 'cancelled', step: 'place' });
    expect(unpackDirs(t.folder)).toEqual([]);
    expect(fs.existsSync(path.join(t.folder, ID, TAG))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(t.data, 'local-engines', 'engines.json'), 'utf8')).installs).toEqual([]);
  }, 30_000);
});

// ------------------------------------------------------------------------------------------------ remove

const freePort = () => new Promise<number>((resolve) => { const srv = net.createServer(); srv.listen(0, '127.0.0.1', () => { const p = (srv.address() as net.AddressInfo).port; srv.close(() => resolve(p)); }); });
/** Runs the stand-in model server in place of the program the profile names. */
const standinSpawn = () => (command: string, args: string[], options: SpawnOptions) => {
  const c = nodeSpawn(process.execPath, [STANDIN, ...args], { ...options, env: { ...options.env, STANDIN_MODE: 'ok', STANDIN_LIFE_MS: '20000' } });
  children.push(c);
  return c;
};

describe.runIf(onWindows)('Removing a build', () => {
  it('removes only a recorded build, only its own folder, never while a profile\'s server runs from it, and says which profiles name it', async () => {
    const s = await github({ [VULKAN_ZIP]: { body: BUILD } });
    const box: { lp?: LaunchProfiles } = {};
    const { folder, data, engines, root } = setup({ base: s.base, profiles: () => box.lp?.report().profiles ?? [] });
    engines.install(ID, TAG);
    await engines.settled();
    const dir = path.join(folder, ID, TAG), binary = path.join(dir, 'llama-server.exe');
    expect(() => engines.remove(ID, 'b1')).toThrow(/no record of installing that build/);
    expect(() => engines.remove('other', TAG)).toThrow(/no record/);
    // a profile runs a server (the stand-in) from the build: Remove is refused and names it
    const model = path.join(root, 'm.gguf'); fs.writeFileSync(model, Buffer.alloc(1024));
    box.lp = new LaunchProfiles({ dataDir: data, spawn: standinSpawn(), pollMs: 100, graceMs: 500 });
    const v = await box.lp.create({ name: 'Built here', backend: 'llama-cpp', executable: binary, model, port: await freePort(), contextTokens: 8192, startTimeoutSec: 10, extraArgs: [] });
    await box.lp.start(v.profile.id);
    await box.lp.settled(v.profile.id);
    expect(box.lp.get(v.profile.id).state).toBe('running');
    expect(() => engines.remove(ID, TAG)).toThrow(/Stop the server of Built here first: its program is in this build's folder/);
    expect(fs.existsSync(binary)).toBe(true);
    await box.lp.stop(v.profile.id);
    // a record that names a folder outside its place is refused, and nothing is deleted
    const file = path.join(data, 'local-engines', 'engines.json'), saved = fs.readFileSync(file, 'utf8');
    const outside = path.join(root, 'outside'); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep');
    const tampered = new LocalEngines({ dataDir: data, library: () => undefined, catalog: () => new LocalCatalog({ dataDir: data, shipped: CATALOG }).report(null) });
    (tampered as unknown as { installs: Array<{ dir: string }> }).installs[0]!.dir = outside;
    expect(() => tampered.remove(ID, TAG)).toThrow(/which is not .*nothing is removed/);
    expect(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8')).toBe('keep');
    // removed: the folder, the record; the profile is left as it is and named
    const r = engines.remove(ID, TAG);
    expect(r).toEqual({ removed: { engine: ID, tag: TAG, dir }, profiles: ['Built here'] });
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.existsSync(folder)).toBe(true);
    // the engine's own folder and .downloads went with it, once empty
    expect(fs.existsSync(path.join(folder, ID))).toBe(false);
    expect(fs.existsSync(path.join(folder, '.downloads'))).toBe(false);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).installs).toEqual([]);
    expect(saved).toContain(TAG);
    expect(box.lp.get(v.profile.id).profile.executable).toBe(binary);
    expect(engines.managedPrograms()).toEqual([]);
    // a link put inside a build's folder since: Remove refuses rather than follow it
    engines.install(ID, TAG);
    await engines.settled();
    const victim = tmp(); fs.writeFileSync(path.join(victim, 'keep.txt'), 'keep');
    fs.symlinkSync(victim, path.join(dir, 'inside'), 'junction');
    expect(() => engines.remove(ID, TAG)).toThrow(/is a link or a reparse point now/);
    expect(fs.readFileSync(path.join(victim, 'keep.txt'), 'utf8')).toBe('keep');
    // and the folder cannot change while a build is recorded in it
    expect(() => engines.setFolder(tmp())).toThrow(/installed in .*Remove it first/);
  }, 60_000);
});

// ------------------------------------------------------------------------------------------------ the report

describe('What the Engines tab is told', () => {
  it('each engine with whether it installs here, hipblas.dll for a ROCm build (by existence only), winget\'s lines, the installer page, and the detected programs', async () => {
    const hip = tmp(); fs.mkdirSync(path.join(hip, 'bin')); fs.writeFileSync(path.join(hip, 'bin', 'hipblas.dll'), '');
    const without = setup({ env: { PATH: '', HIP_PATH: '' } });
    const r = await without.engines.report();
    expect(r.folder).toMatchObject({ path: without.folder, freeBytes: DRIVE.freeBytes });
    const row = (id: string) => r.engines.find(e => e.id === id)!;
    expect(row(ID)).toMatchObject({ installable: { ok: true }, source: 'github-release', repo: REPO, installs: [], verdict: { applies: null } });
    expect(row('llama-test-rocm').hipblas).toEqual({ found: false, text: 'Needs the AMD HIP SDK: hipblas.dll was not found on this PC.' });
    expect(row(ID).hipblas).toBeUndefined();
    expect(row('llama-test-winget')).toMatchObject({ installable: { ok: false }, winget: { install: 'winget install ggml.llamacpp', upgrade: 'winget upgrade ggml.llamacpp' } });
    expect(row('ollama')).toMatchObject({ installerPage: 'https://ollama.com/download/windows', detected: { kind: 'ollama', installed: null } });
    expect(row('comfy-test').installable).toMatchObject({ ok: false });
    expect(r.detected.map(d => d.kind)).toEqual(['lm-studio', 'strata']);
    expect(r.install).toBeNull();
    const withHip = setup({ env: { PATH: '', HIP_PATH: hip } });
    expect((await withHip.engines.report()).engines.find(e => e.id === 'llama-test-rocm')!.hipblas).toEqual({ found: true, where: path.win32.join(hip, 'bin', 'hipblas.dll'), text: `hipblas.dll was found at ${path.win32.join(hip, 'bin', 'hipblas.dll')}, which this build needs.` });
    const onPath = setup({ env: { PATH: `C:\\nowhere;${path.join(hip, 'bin')}` } });
    expect((await onPath.engines.report()).engines.find(e => e.id === 'llama-test-rocm')!.hipblas).toMatchObject({ found: true });
  });

  it('cockpit plan C4: the abort a Cancel sends ends the command through the thread that runs it, and the answer comes from its exit', async () => {
    if (!onWindows) return;
    const ping = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'PING.EXE');
    const stop = new AbortController(), started = Date.now();
    setTimeout(() => stop.abort(), 300);
    const r = await runCliOffThread({ path: ping, needsShell: false }, ['-n', '30', '127.0.0.1'], { timeoutMs: 15_000, signal: stop.signal });
    expect(r.ok).toBe(false);
    expect(r.timedOut).toBe(false);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 20_000);
});

// ------------------------------------------------------------------------------------------------ the routes

describe('The routes for engines', () => {
  it('only the owner\'s page (page key, approval token, Origin) changes anything; GET starts no process and asks no machine; paused refuses', async () => {
    const s = await github({ [VULKAN_ZIP]: { body: BUILD } });
    const h = testApp(), folder = tmp();
    const runs: string[][] = [], fetched: string[] = [];
    const spyFetch = ((url: string, init: RequestInit) => { fetched.push(url); return fetch(url, init); }) as (url: string, init: RequestInit) => Promise<Response>;
    const lib = new ModelLibrary({ dataDir: h.config.dataDir, drive: async () => DRIVE, allowLoopbackHttp: true, pause: h.ctx.pause });
    libraries.push(lib);
    h.ctx.localModels = lib;
    const cat = new LocalCatalog({ dataDir: h.config.dataDir, shipped: CATALOG });
    h.ctx.localEngines = new LocalEngines({ dataDir: h.config.dataDir, pause: h.ctx.pause, library: () => h.ctx.localModels, catalog: () => cat.report(null), releases: { apiBase: s.base, downloadBase: s.base, fetch: spyFetch }, drive: async () => DRIVE, run: async (file, args, ms, signal) => { runs.push(args); return defaultUnpackRun(file, args, ms, signal); } });
    installers.push(h.ctx.localEngines);
    const owner = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
    const partial = [{ ...owner, ...NO_PAGE_KEY }, { origin: 'http://127.0.0.1:4871' }, { 'x-agentic-os-approval': h.ctx.orchestration.approvalToken }];
    for (const headers of partial) {
      expect((await call(h.app, 'POST', '/api/local/engines/folder', { path: folder }, headers)).status).toBe(403);
      expect((await call(h.app, 'POST', '/api/local/engines/check', { engine: ID }, headers)).status).toBe(403);
      expect((await call(h.app, 'POST', '/api/local/engines/install', { engine: ID }, headers)).status).toBe(403);
      expect((await call(h.app, 'POST', '/api/local/engines/cancel', {}, headers)).status).toBe(403);
      expect((await call(h.app, 'POST', '/api/local/engines/remove', { engine: ID, tag: TAG }, headers)).status).toBe(403);
    }
    // the report: files and state only
    const got = await call(h.app, 'GET', '/api/local/engines');
    expect(got.status).toBe(200);
    expect(got.json).toMatchObject({ folder: null, install: null, catalogFolder: path.join(h.config.dataDir, 'local-catalog'), engines: expect.arrayContaining([expect.objectContaining({ id: ID, installable: { ok: true } })]) });
    expect(runs).toEqual([]);
    expect(fetched).toEqual([]);
    expect(s.seen).toHaveLength(0);
    // paused: every change is refused, with nothing asked of GitHub
    await h.ctx.pause.setLevel('hold', 'test');
    for (const [url, body] of [['/api/local/engines/folder', { path: folder }], ['/api/local/engines/check', { engine: ID }], ['/api/local/engines/install', { engine: ID }], ['/api/local/engines/remove', { engine: ID, tag: TAG }]] as const) expect((await call(h.app, 'POST', url, body, owner)).json, url).toMatchObject({ code: 'PAUSED' });
    expect(s.seen).toHaveLength(0);
    await h.ctx.pause.setLevel('off', 'test');
    expect((await call(h.app, 'POST', '/api/local/engines/folder', { path: folder }, owner)).json).toEqual({ folder });
    expect((await call(h.app, 'POST', '/api/local/engines/folder', { path: 'relative' }, owner)).json).toMatchObject({ code: 'BAD_REQUEST' });
    expect((await call(h.app, 'POST', '/api/local/engines/check', { engine: ID }, owner)).json).toMatchObject({ engine: ID, tag: TAG, installed: false });
    expect((await call(h.app, 'POST', '/api/local/engines/check', { engine: 'nope' }, owner)).json).toMatchObject({ code: 'NOT_FOUND' });
    expect((await call(h.app, 'POST', '/api/local/engines/install', { engine: 'llama-test-winget' }, owner)).json).toMatchObject({ code: 'UNSUPPORTED' });
    expect((await call(h.app, 'POST', '/api/local/engines/cancel', {}, owner)).json).toMatchObject({ code: 'CONFLICT' });
    expect(fetched).toEqual([`${s.base}/repos/${REPO}/releases?per_page=10`]);
  }, 30_000);
});
