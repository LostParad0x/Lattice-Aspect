import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalMedia } from '../local-media/service.js';
import { ModelLibrary, type DriveSpace } from '../local/models.js';
import { defaultUnpackRun, type UnpackRun } from '../local/engines.js';
import { NO_CARD_TEXT, chooseComfyCard, comfyEntryProblem, comfyListing } from '../../shared/local-media-find.js';
import type { HardwareProfile } from '../../shared/local-hardware.js';

/**
 * Download and install ComfyUI (2026-11-23). Every byte comes from a stand-in of GitHub on 127.0.0.1 that this test starts
 * and closes (its release list, the release address answered with a redirect to a "storage" path, as GitHub does, and the
 * storage, with Range for a resume). The archives are a small real .7z made by 7-Zip with ComfyUI's own release switches
 * (fixtures/comfyui-portable-mini.7z: LZMA2, BCJ2, solid) and ones Windows' own tar writes here; the unpacking is Windows'
 * own tar.exe, as in the app. The home is a temp folder. Nothing reaches the network and nothing is run.
 */

const GIB = 1024 ** 3;
const here = path.dirname(fileURLToPath(import.meta.url));
const MINI = fs.readFileSync(path.join(here, 'fixtures', 'comfyui-portable-mini.7z'));
const TAR = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
const REPO = 'Comfy-Org/ComfyUI', AMD = 'ComfyUI_windows_portable_amd.7z', NVIDIA = 'ComfyUI_windows_portable_nvidia.7z';
const dirs: string[] = [], servers: http.Server[] = [], services: LocalMedia[] = [], libraries: ModelLibrary[] = [];
afterEach(async () => {
  for (const s of services.splice(0)) await s.shutdown().catch(() => undefined);
  for (const l of libraries.splice(0)) await l.shutdown().catch(() => undefined);
  for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise<void>(r => s.close(() => r())); }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch { /* left for the OS */ } }
});
const tmp = () => { const d = fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'cinst-')); dirs.push(d); return d; };
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const write = (file: string, data: string | Buffer = '') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data); };
async function until(test: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!test()) { if (Date.now() > end) throw new Error('timed out waiting'); await new Promise(r => setTimeout(r, 20)); }
}

/** A .7z Windows' own tar writes from a tree made by `make` (stored, so a large file stays large for a slow stand-in). */
function sevenZip(make: (root: string) => void, tops = ['ComfyUI_windows_portable']): Buffer {
  const d = tmp(), src = path.join(d, 'src'), out = path.join(d, 'out.7z');
  fs.mkdirSync(src);
  make(src);
  execFileSync(TAR, ['--format', '7zip', '--options', '7zip:compression=store', '-cf', out, '-C', src, ...tops], { windowsHide: true, timeout: 30_000 });
  return fs.readFileSync(out);
}
const fakePortable = (root: string, more: (r: string) => void = () => undefined) => {
  const r = path.join(root, 'ComfyUI_windows_portable');
  write(path.join(r, 'python_embeded', 'python.exe'), 'MZ not a real python');
  write(path.join(r, 'ComfyUI', 'main.py'), '# stand-in');
  write(path.join(r, 'ComfyUI', 'comfy', '__init__.py'));
  write(path.join(r, 'ComfyUI', 'comfyui_version.py'), '__version__ = "0.46.0"\n');
  write(path.join(r, 'run_amd_gpu.bat'), 'pause');
  more(r);
};

// ------------------------------------------------------------------------------------------------ a stand-in for GitHub

interface Blob { body: Buffer; digest?: string | null; slowMs?: number }
interface Gh { base: string; ranges: string[]; storage: () => number; release: { tag: string; files: Record<string, Blob>; before: unknown[] } }
async function github(files: Record<string, Blob>, tag = 'v0.46.0', before: unknown[] = []): Promise<Gh> {
  const gh: Gh = { base: '', ranges: [], storage: () => hits, release: { tag, files, before } };
  let hits = 0;
  const server = http.createServer((req, res) => {
    const url = decodeURIComponent((req.url ?? '/').split('?')[0]!), rel = gh.release;
    if (url === `/repos/${REPO}/releases`) {
      const build = { tag_name: rel.tag, published_at: '2026-11-18T22:55:32Z', draft: false, prerelease: false, assets: Object.entries(rel.files).map(([name, b]) => ({ name, size: b.body.length, digest: b.digest === null ? null : `sha256:${b.digest ?? sha(b.body)}`, browser_download_url: `${gh.base}/${REPO}/releases/download/${rel.tag}/${name}` })) };
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify([...rel.before, build]));
      return;
    }
    const dl = `/${REPO}/releases/download/${rel.tag}/`;
    if (url.startsWith(dl) && rel.files[url.slice(dl.length)]) { res.writeHead(302, { location: `/storage/${encodeURIComponent(url.slice(dl.length))}` }).end(); return; }
    const b = url.startsWith('/storage/') ? rel.files[url.slice('/storage/'.length)] : undefined;
    if (!b) { res.writeHead(404).end(); return; }
    hits++;
    if (req.headers.range) gh.ranges.push(req.headers.range);
    const m = /^bytes=(\d+)-$/.exec(req.headers.range ?? ''), start = m ? Number(m[1]) : 0, part = b.body.subarray(start);
    const headers = { etag: `"${sha(b.body).slice(0, 8)}"`, 'content-length': part.length, 'content-type': 'application/octet-stream' };
    if (m) res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${b.body.length - 1}/${b.body.length}` }); else res.writeHead(200, headers);
    if (!b.slowMs) { res.end(part); return; }
    let i = 0;
    const step = () => { if (res.destroyed || res.writableEnded) return; if (i >= part.length) { res.end(); return; } res.write(part.subarray(i, i + 4096)); i += 4096; setTimeout(step, b.slowMs); };
    step();
  });
  servers.push(server);
  const port = await new Promise<number>(r => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)));
  gh.base = `http://127.0.0.1:${port}`;
  return gh;
}

// ------------------------------------------------------------------------------------------------ the service under test

const gpu = (vendor: 'amd' | 'nvidia', name: string, gib: number | null, integrated = false) => ({ id: name, name, vendor, vendorId: null, deviceId: null, driver: null, integrated: { value: integrated, source: 'name' as const }, dedicatedTotalBytes: { value: gib === null ? null : gib * GIB, source: 'cim' as const }, dedicatedUsedBytes: { value: null, source: 'none' as const }, dedicatedFreeBytes: { value: null, source: 'none' as const } });
const hardware = (gpus: ReturnType<typeof gpu>[]): HardwareProfile => ({ at: '2026-11-23T00:00:00Z', tookMs: 1, platform: 'win32', gpus, left: [], memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 40 * GIB, source: 'node-os' } }, routes: [], sources: [], notes: [] });
const R9700 = gpu('amd', 'AMD Radeon AI PRO R9700', 32), RTX = gpu('nvidia', 'NVIDIA GeForce RTX 4080 SUPER', 16);

interface Setup { gh?: Gh; gpus?: ReturnType<typeof gpu>[] | null; drive?: () => DriveSpace | null; pause?: { holding: () => string | undefined }; run?: UnpackRun; library?: boolean }
function setup(o: Setup = {}) {
  const root = tmp(), home = path.join(root, 'home'), data = path.join(root, 'data');
  fs.mkdirSync(home);
  const drive = async () => (o.drive ? o.drive() : { freeBytes: 500 * GIB, totalBytes: 1000 * GIB });
  const lib = new ModelLibrary({ dataDir: data, drive, allowLoopbackHttp: true, ...(o.pause ? { pause: o.pause } : {}) });
  libraries.push(lib);
  const m = new LocalMedia({
    dataDir: data, home, ...(o.pause ? { pause: o.pause } : {}), library: () => (o.library === false ? undefined : lib), hardware: async () => (o.gpus === null ? null : hardware(o.gpus ?? [R9700])),
    install: { releases: { apiBase: o.gh?.base ?? 'http://127.0.0.1:9', downloadBase: o.gh?.base ?? 'http://127.0.0.1:9' }, downloadHosts: ['127.0.0.1'], drive, diskPollMs: 50, ...(o.run ? { run: o.run } : {}) },
  });
  services.push(m);
  const folder = path.join(home, 'Lattice Aspect', 'ComfyUI');
  return { root, home, data, lib, m, folder, target: path.join(folder, 'ComfyUI_windows_portable'), downloads: path.join(folder, '.downloads') };
}

// ------------------------------------------------------------------------------------------------ the card and the rules

describe('which ComfyUI to install, and the archive\'s rules', () => {
  it('picks the AMD or NVIDIA build by the card with more memory, never the processor\'s own graphics', () => {
    expect(chooseComfyCard([R9700, RTX])).toMatchObject({ vendor: 'amd', engine: 'comfyui-portable-amd', name: 'AMD Radeon AI PRO R9700' });
    expect(chooseComfyCard([gpu('nvidia', 'RTX 4090', 24), gpu('amd', 'RX 7600', 8)])).toMatchObject({ vendor: 'nvidia', engine: 'comfyui-portable-nvidia' });
    expect(chooseComfyCard([gpu('amd', 'AMD Radeon(TM) Graphics', 2, true), RTX])).toMatchObject({ vendor: 'nvidia' });
    expect(chooseComfyCard([gpu('amd', 'AMD Radeon(TM) Graphics', 2, true)])).toEqual({ none: NO_CARD_TEXT });
    expect(chooseComfyCard([])).toEqual({ none: NO_CARD_TEXT });
  });

  it('takes the names the AMD build holds (full-width characters stored as * and the rest), and refuses the dangerous ones', () => {
    for (const ok of ['ComfyUI_windows_portable/python_embeded/Lib/site-packages/torch/lib/aotriton.images/amd-gfx11xx/flash/attn_fwd/FONLY__*bf16@16_128_F_F_0_0___gfx11xx.aks2', 'a/b:c.txt', 'a/"q"<x>|y', 'caf\uFFFD/x', 'ComfyUI_windows_portable/']) expect(comfyEntryProblem(ok), ok).toBeUndefined();
    for (const [bad, why] of [['../x', /climbs out/], ['/etc/x', /absolute/], ['C:/x', /drive/], ['a\\b', /backslash/], ['a/what?.txt', /tar cannot read/], ['a/con', /device/], ['a/x.', /dot or a space/], ['a/\tb', /control/], ['', /empty/]] as const) expect(comfyEntryProblem(bad), bad).toMatch(why);
    expect(comfyListing(['T/', 'T/python_embeded/python.exe', 'T/ComfyUI/main.py'], 'x.7z')).toEqual({ top: 'T' });
    expect(comfyListing(['T/python_embeded/python.exe', 'T/ComfyUI/main.py', 'U/x'], 'x.7z')).toMatchObject({ problem: expect.stringMatching(/does not hold one folder at its top/) });
    expect(comfyListing(['T/ComfyUI/main.py'], 'x.7z')).toMatchObject({ problem: expect.stringMatching(/has no T\/python_embeded\/python\.exe/) });
    expect(comfyListing(['T/a', 'T/A', 'T/python_embeded/python.exe', 'T/ComfyUI/main.py'], 'x.7z')).toMatchObject({ problem: expect.stringMatching(/same name but for case/) });
    expect(comfyListing(Array.from({ length: 11 }, (_, i) => `T/${i}`), 'x.7z', 10)).toMatchObject({ problem: expect.stringMatching(/11 entries, more than the 10/) });
  });
});

// ------------------------------------------------------------------------------------------------ check and install

describe('Download and install ComfyUI', () => {
  it('says before the press what it will fetch, where it goes and the room; nothing is downloaded', async () => {
    const gh = await github({ [AMD]: { body: MINI }, [NVIDIA]: { body: Buffer.from('nvidia') } }, 'v0.46.0', [{ tag_name: 'v0.47.0-rc1', published_at: '2026-11-21T00:00:00Z', draft: false, prerelease: true, assets: [] }]);
    const { m, folder, target } = setup({ gh });
    await m.installer.check();
    const plan = m.finder().install.plan!;
    expect(plan).toMatchObject({ card: { vendor: 'amd', name: 'AMD Radeon AI PRO R9700' }, engineName: 'ComfyUI portable (AMD)', repo: REPO, licence: 'GPL-3.0', homepage: 'https://github.com/Comfy-Org/ComfyUI', tag: 'v0.46.0', asset: { name: AMD, bytes: MINI.length, sha256: sha(MINI) }, folder, target, room: { enough: true } });
    expect(plan.room!.neededBytes).toBe(MINI.length * 5);
    expect(gh.storage()).toBe(0);
    expect(fs.existsSync(folder)).toBe(false);
    // the NVIDIA card picks the NVIDIA file; no card offers nothing; an unread reading says so
    expect((await setup({ gh, gpus: [RTX] }).m.installer.check()).asset!.name).toBe(NVIDIA);
    expect((await setup({ gh, gpus: [] }).m.installer.check())).toMatchObject({ problem: NO_CARD_TEXT });
    expect((await setup({ gh, gpus: null }).m.installer.check()).problem).toMatch(/could not be read/);
    expect((await setup({ gh, drive: () => ({ freeBytes: MINI.length, totalBytes: GIB }) }).m.installer.check()).room).toMatchObject({ enough: false });
  });

  it('downloads, verifies, unpacks with Windows\' own tar, checks and records the real-switches .7z as an install, writing nothing elsewhere', async () => {
    const gh = await github({ [AMD]: { body: MINI } });
    const { m, home, target, downloads } = setup({ gh });
    const plan = await m.installer.check();
    const started = m.installer.start({ tag: plan.tag });
    expect(started).toMatchObject({ state: 'running', step: 'release' });
    await m.installer.settled();
    const v = m.finder().install.install!;
    expect(v.detail).toMatch(/ComfyUI 0\.46\.0 is installed in .*ComfyUI_windows_portable: \d+ files.*verified against the release's SHA-256/);
    expect(v).toMatchObject({ state: 'done', tag: 'v0.46.0', verified: true, dir: target });
    expect(v.steps.map(s => s.state)).toEqual(['done', 'done', 'done', 'done', 'done']);
    // recorded as the form records one: the same record as adding that folder by hand
    const rec = m.report().installs.map(x => x.install);
    expect(rec).toEqual([expect.objectContaining({ id: v.install, kind: 'portable', folder: target, root: target, python: path.join(target, 'python_embeded', 'python.exe'), mainArg: 'ComfyUI\\main.py', version: '0.46.0' })]);
    await expect(m.addInstalls({ folder: target })).rejects.toThrow(/already added/);
    // the full-width name tar writes back, as 7-Zip does
    expect(fs.readdirSync(path.join(target, 'python_embeded', 'Lib', 'site-packages', 'torch', 'lib', 'aotriton.images', 'amd-gfx11xx', 'flash'))).toEqual(['FONLY__\uFF0Abf16@16_128___gfx11xx.aks2']);
    expect(fs.readFileSync(path.join(target, 'python_embeded', 'python.exe')).subarray(0, 2).toString()).toBe('MZ');
    // the download and the unpack folder are gone; nothing outside <home>\Lattice Aspect\ComfyUI
    expect(fs.existsSync(downloads)).toBe(false);
    expect(fs.readdirSync(path.dirname(target))).toEqual(['ComfyUI_windows_portable']);
    expect(fs.readdirSync(home)).toEqual(['Lattice Aspect']);
  });

  it('a release with no SHA-256 is installed and said not verified; a wrong one keeps nothing', async () => {
    const plain = await github({ [AMD]: { body: MINI, digest: null } });
    const a = setup({ gh: plain });
    await a.m.installer.start({ tag: (await a.m.installer.check()).tag });
    await a.m.installer.settled();
    expect(a.m.finder().install.install).toMatchObject({ state: 'done', verified: null, detail: expect.stringMatching(/not verified: GitHub gives no SHA-256/) });
    const wrong = await github({ [AMD]: { body: MINI, digest: sha(Buffer.from('another file')) } });
    const b = setup({ gh: wrong });
    await b.m.installer.start({ tag: (await b.m.installer.check()).tag });
    await b.m.installer.settled();
    const v = b.m.finder().install.install!;
    expect(v).toMatchObject({ state: 'failed', step: 'download', verified: false });
    expect(v.detail).toMatch(/Failed at "download": .*isn’t the file that was published/);
    expect(b.m.report().installs).toEqual([]);
    expect(fs.readdirSync(b.downloads)).toEqual([]);
  });

  it('Cancel keeps the part, and Try again resumes it from where it stopped', async () => {
    const big = sevenZip((r) => fakePortable(r, (p) => write(path.join(p, 'python_embeded', 'big.bin'), randomBytes(600_000))));
    const gh = await github({ [AMD]: { body: big, slowMs: 8 } });
    const { m, downloads } = setup({ gh });
    const tag = (await m.installer.check()).tag;
    m.installer.start({ tag });
    // Received chunks can still be buffered when cancellation closes the stream.
    // Wait for the file stream to report enough written bytes for the retention assertion.
    await until(() => (m.finder().install.install?.download?.writtenBytes ?? 0) > 40_000);
    const cancelled = await m.installer.cancel();
    expect(cancelled).toMatchObject({ state: 'cancelled' });
    expect(cancelled.detail).toMatch(/Cancelled at "download"\. Nothing is installed\. The .* downloaded is kept: Try again goes on from there\./);
    const kept = fs.statSync(path.join(downloads, `${AMD}.part`)).size;
    expect(kept).toBeGreaterThan(40_000);
    expect(m.finder().install.plan!.keptBytes).toBe(kept);
    gh.release.files[AMD]!.slowMs = 0;
    m.installer.start({ tag });
    await m.installer.settled();
    expect(m.finder().install.install).toMatchObject({ state: 'done', verified: true });
    expect(gh.ranges).toEqual([`bytes=${kept}-`]);
  });

  it('a failed step is named, and Try again goes on with the download kept whole', async () => {
    let fail = true;
    const run: UnpackRun = async (file, args, ms, signal) => (args[0] === '-x' && fail ? ((fail = false), { ok: false, code: 1, stdout: '', stderr: 'tar.exe: a stand-in failure', timedOut: false }) : defaultUnpackRun(file, args, ms, signal));
    const gh = await github({ [AMD]: { body: MINI } });
    const { m, folder } = setup({ gh, run });
    const tag = (await m.installer.check()).tag;
    m.installer.start({ tag });
    await m.installer.settled();
    const failed = m.finder().install.install!;
    expect(failed).toMatchObject({ state: 'failed', step: 'unpack' });
    expect(failed.detail).toMatch(/^Failed at "unpack": tar could not unpack ComfyUI_windows_portable_amd\.7z: tar\.exe: a stand-in failure Nothing is installed\. The 2\.\d+ KB|^Failed at "unpack": tar could not unpack/);
    expect(failed.steps.find(s => s.step === 'unpack')).toMatchObject({ state: 'failed' });
    expect(fs.readdirSync(folder).filter(n => n.startsWith('.unpack-'))).toEqual([]);
    const fetched = gh.storage();
    m.installer.start({ tag });
    await m.installer.settled();
    expect(m.finder().install.install).toMatchObject({ state: 'done', verified: true });
    expect(gh.storage()).toBe(fetched);
  });

  it('refuses an archive its rules refuse (deleting it), one that is not a .7z, a newer release, a folder already there and no room', async () => {
    const two = sevenZip((r) => { fakePortable(r); write(path.join(r, 'Other', 'x.txt'), 'x'); }, ['ComfyUI_windows_portable', 'Other']);
    const a = setup({ gh: await github({ [AMD]: { body: two } }) });
    await a.m.installer.start({ tag: (await a.m.installer.check()).tag });
    await a.m.installer.settled();
    expect(a.m.finder().install.install!.detail).toMatch(/does not hold one folder at its top.*It was deleted\./);
    expect(fs.readdirSync(a.downloads)).toEqual([]);

    const b = setup({ gh: await github({ [AMD]: { body: Buffer.from('PK\x03\x04 not a 7z at all') } }) });
    await b.m.installer.start({ tag: (await b.m.installer.check()).tag });
    await b.m.installer.settled();
    expect(b.m.finder().install.install!.detail).toMatch(/is not a \.7z archive/);

    const gh = await github({ [AMD]: { body: MINI } });
    const c = setup({ gh });
    const tag = (await c.m.installer.check()).tag!;
    gh.release.tag = 'v0.47.0';
    c.m.installer.start({ tag });
    await c.m.installer.settled();
    expect(c.m.finder().install.install!.detail).toMatch(/A newer ComfyUI was published since the card was read: v0\.47\.0/);
    expect(gh.storage()).toBe(0);

    gh.release.tag = 'v0.46.0';
    const d = setup({ gh });
    write(path.join(d.target, 'mine.txt'), 'the owner\'s');
    d.m.installer.start({ tag: (await d.m.installer.check()).tag });
    await d.m.installer.settled();
    expect(d.m.finder().install.install!.detail).toMatch(/is already there; nothing is put over it/);
    expect(fs.readdirSync(d.target)).toEqual(['mine.txt']);

    const e = setup({ gh, drive: () => ({ freeBytes: MINI.length * 3, totalBytes: GIB }) });
    e.m.installer.start({ tag: (await e.m.installer.check()).tag });
    await e.m.installer.settled();
    expect(e.m.finder().install.install!.detail).toMatch(/Not enough room/);
  });

  it('is refused while paused, without the check, beside another transfer, and without Local models; the pause stops it', async () => {
    let held: string | undefined;
    const pause = { holding: () => held };
    const big = sevenZip((r) => fakePortable(r, (p) => write(path.join(p, 'python_embeded', 'big.bin'), randomBytes(300_000))));
    const gh = await github({ [AMD]: { body: big, slowMs: 10 } });
    const { m, lib } = setup({ gh, pause });
    expect(() => m.installer.start({ tag: 'v0.46.0' })).toThrow(/Look at what will be installed first/);
    const tag = (await m.installer.check()).tag;
    held = 'Lattice Aspect is paused.';
    expect(() => m.installer.start({ tag })).toThrow(/paused/);
    held = undefined;
    const other = lib.reserveTransfer('An engine install is running (llama.cpp). One transfer at a time.');
    expect(() => m.installer.start({ tag })).toThrow(/An engine install is running/);
    lib.releaseTransfer(other);
    m.installer.start({ tag });
    await until(() => (m.finder().install.install?.download?.receivedBytes ?? 0) > 8_000);
    held = 'Lattice Aspect is paused.';
    await m.installer.settled();
    expect(m.finder().install.install).toMatchObject({ state: 'stopped' });
    expect(m.finder().install.install!.detail).toMatch(/Stopped because Lattice Aspect is paused/);
    const off = setup({ gh, library: false });
    await off.m.installer.check();
    expect(() => off.m.installer.start({ tag })).toThrow(/Local models module is off/);
    expect(off.m.finder().install.unavailable).toMatch(/Local models/);
  });
});
