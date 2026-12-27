import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { ModelLibrary, type DriveSpace } from '../local/models.js';
import { SetupDownloader, type SetupDownloadOptions } from '../voice/setup-download.js';
import { AUDIOCPP_PACKAGE, AUDIOCPP_RELEASE, HEARING_RELEASE, SPEECHCPP_PACKAGE, SPEECHCPP_RELEASE, STARTER_VOICES, type VoiceSetupDownload, type VoiceSetupReport } from '../../shared/voice-setup.js';
import type { HardwareProfile } from '../../shared/local-hardware.js';
import type { ModuleId } from '../../shared/modules.js';
import { call, testApp } from './helpers.js';

/**
 * The one-press voice setup's downloads (2026-11-23; server/voice/setup-download.ts) against stand-ins for GitHub and
 * Hugging Face on 127.0.0.1 (each answer as those sites give it: the release list, a redirect to storage, ranges), the
 * model manager's own download, and Windows' own tar.exe unpacking small zips written here. Nothing reaches the network, no
 * program is run, and no folder but each test's own is written.
 */

const dirs: string[] = [], servers: http.Server[] = [], libraries: ModelLibrary[] = [], downloaders: SetupDownloader[] = [];
afterEach(async () => {
  for (const d of downloaders.splice(0)) await d.shutdown();
  for (const l of libraries.splice(0)) await l.shutdown().catch(() => undefined);
  for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise<void>((r) => s.close(() => r())); }
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 });
});
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-voice-dl-')); dirs.push(d); return d; };

// ---------------------------------------------------------------- a small zip writer (stored entries; the engine installs' own test writes them the same way)
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = CRC[(c ^ x) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function zip(entries: Array<[string, string | null]>): Buffer {
  const parts: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const [name, raw] of entries) {
    const data = raw === null ? Buffer.alloc(0) : Buffer.from(raw), n = Buffer.from(name, 'utf8'), crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(n.length, 26);
    parts.push(local, n, data);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(20, 6); head.writeUInt16LE(0x0800, 8); head.writeUInt16LE(0x21, 14);
    head.writeUInt32LE(crc, 16); head.writeUInt32LE(data.length, 20); head.writeUInt32LE(data.length, 24); head.writeUInt16LE(n.length, 28); head.writeUInt32LE(raw === null ? 0x10 : 0, 38); head.writeUInt32LE(offset, 42);
    central.push(head, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}

const [BIN_NAME, CUDART_NAME] = [AUDIOCPP_RELEASE.files[0].name, AUDIOCPP_RELEASE.files[1].name];
const BIN = zip([['audiocpp_server.exe', 'MZ a stand-in, never run'], ['audiocpp_cli.exe', 'MZ'], ['ggml-cuda.dll', 'MZ'], ['model_specs/', null], ['model_specs/fish_drama3.json', '{}'], ['LICENSE', 'Apache-2.0']]);
const CUDART = zip([['cudart64_13.dll', 'MZ'], ['cublas64_13.dll', 'MZ']]);
const PACKAGE = Buffer.alloc(200_000, 7);
/** A stand-in Silero VAD, and a stand-in of Parakeet's .tar.bz2 written with Windows' own tar (the app unpacks it the same
 * way): its top folder holding the four model files, a README and a test wav, as the published archive does. */
const VAD = Buffer.alloc(40_000, 3);
const ASR_TOP = HEARING_RELEASE.asr.folder;
const ASR = (() => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-voice-dl-asr-')), top = path.join(d, ASR_TOP);
  fs.mkdirSync(path.join(top, 'test_wavs'), { recursive: true });
  for (const f of ['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt', 'README.md', 'test_wavs/0.wav']) fs.writeFileSync(path.join(top, f), `stand-in ${f}`);
  execFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'), ['-cjf', path.join(d, HEARING_RELEASE.asr.file), '-C', d, ASR_TOP], { windowsHide: true, timeout: 30_000 });
  const body = fs.readFileSync(path.join(d, HEARING_RELEASE.asr.file));
  fs.rmSync(d, { recursive: true, force: true });
  return body;
})();
const HEARING = { ...HEARING_RELEASE, vad: { ...HEARING_RELEASE.vad, bytes: VAD.length, sha256: sha(VAD) }, asr: { ...HEARING_RELEASE.asr, bytes: ASR.length, sha256: sha(ASR) } };
const VOICE_WAV = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(1024, 5)]);
const STARTER = STARTER_VOICES.map((v) => ({ ...v, bytes: VOICE_WAV.length, sha256: sha(VOICE_WAV) }));

interface Blob { body: Buffer; slowMs?: number }
interface Seen { path: string; range?: string; auth?: string; cookie?: string }

/** One stand-in for GitHub's release list and downloads and Hugging Face's resolve address, with storage behind redirects. */
async function sites(o: { files?: Record<string, Blob>; pkg?: Blob; vad?: Blob; asr?: Blob; limited?: boolean; gone?: boolean } = {}) {
  const files = o.files ?? { [BIN_NAME]: { body: BIN }, [CUDART_NAME]: { body: CUDART } }, pkg = o.pkg ?? { body: PACKAGE };
  const seen: Seen[] = [];
  let base = '';
  const serve = (b: Blob, req: http.IncomingMessage, res: http.ServerResponse) => {
    const m = /^bytes=(\d+)-$/.exec(req.headers.range ?? ''), start = m ? Number(m[1]) : 0, part = b.body.subarray(start);
    const headers = { etag: `"${sha(b.body).slice(0, 8)}"`, 'content-length': part.length, 'content-type': 'application/octet-stream' };
    if (m) res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${b.body.length - 1}/${b.body.length}` }); else res.writeHead(200, headers);
    if (!b.slowMs) { res.end(part); return; }
    let i = 0;
    const step = () => { if (res.destroyed || res.writableEnded) return; if (i >= part.length) { res.end(); return; } res.write(part.subarray(i, i + 4096)); i += 4096; setTimeout(step, b.slowMs); };
    step();
  };
  // each release as GitHub's API gives it by its tag: what its files are now, whatever the app shipped with
  const release = (repo: string, tag: string, held: Record<string, Blob>) => ({ tag_name: tag, published_at: '2026-11-10T08:00:00Z', draft: false, prerelease: false,
    assets: Object.entries(held).map(([name, b]) => ({ name, size: b.body.length, digest: `sha256:${sha(b.body)}`, browser_download_url: `${base}/${repo}/releases/download/${tag}/${name}` })) });
  const server = http.createServer((req, res) => {
    const url = decodeURIComponent((req.url ?? '/').split('?')[0]!);
    seen.push({ path: url, ...(req.headers.range ? { range: req.headers.range } : {}), ...(req.headers.authorization ? { auth: req.headers.authorization } : {}), ...(req.headers.cookie ? { cookie: req.headers.cookie } : {}) });
    if (url.startsWith('/repos/') && o.limited) { res.writeHead(403, { 'x-ratelimit-remaining': '0' }).end('{}'); return; }
    const json = (body: unknown) => { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body)); };
    if (url === `/repos/${AUDIOCPP_RELEASE.repo}/releases/tags/v0.9.6` && !o.gone) { json(release(AUDIOCPP_RELEASE.repo, 'v0.9.6', files)); return; }
    if (url === `/repos/${HEARING_RELEASE.repo}/releases/tags/${HEARING_RELEASE.tag}`) { json(release(HEARING_RELEASE.repo, HEARING_RELEASE.tag, { [HEARING_RELEASE.vad.file]: o.vad ?? { body: VAD }, [HEARING_RELEASE.asr.file]: o.asr ?? { body: ASR } })); return; }
    const dl = `/${AUDIOCPP_RELEASE.repo}/releases/download/v0.9.6/`;
    if (url.startsWith(dl) && files[url.slice(dl.length)]) { res.writeHead(302, { location: `/storage/${encodeURIComponent(url.slice(dl.length))}` }).end(); return; }
    if (url === `/${AUDIOCPP_PACKAGE.repo}/resolve/${AUDIOCPP_PACKAGE.revision}/${AUDIOCPP_PACKAGE.file}`) { res.writeHead(302, { location: '/storage/package' }).end(); return; }
    if (url === '/storage/package') { serve(pkg, req, res); return; }
    // the hearing models: sherpa-onnx's asr-models release, sent on to storage as GitHub does
    const hear = `/${HEARING_RELEASE.repo}/releases/download/${HEARING_RELEASE.tag}/`;
    if (url === `${hear}${HEARING_RELEASE.vad.file}`) { res.writeHead(302, { location: '/storage/hearing-vad' }).end(); return; }
    if (url === `${hear}${HEARING_RELEASE.asr.file}`) { res.writeHead(302, { location: '/storage/hearing-asr' }).end(); return; }
    if (url === '/storage/hearing-vad') { serve(o.vad ?? { body: VAD }, req, res); return; }
    if (url === '/storage/hearing-asr') { serve(o.asr ?? { body: ASR }, req, res); return; }
    for (const v of STARTER_VOICES) {
      if (url === `/${v.repo}/resolve/${v.revision}/${v.remotePath}`) { res.writeHead(302, { location: `/storage/voice-${v.id}` }).end(); return; }
      if (url === `/storage/voice-${v.id}`) { serve({ body: VOICE_WAV }, req, res); return; }
    }
    if (url.startsWith('/storage/')) { const b = files[url.slice('/storage/'.length)]; if (b) { serve(b, req, res); return; } }
    res.writeHead(404).end();
  });
  servers.push(server);
  const port = await new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)));
  base = `http://127.0.0.1:${port}`;
  return { base, seen, storage: () => seen.filter((s) => s.path.startsWith('/storage/')) };
}

const DRIVE: DriveSpace = { totalBytes: 2e12, freeBytes: 1e12 } as DriveSpace;
function downloader(base: string, o: Partial<Omit<SetupDownloadOptions, 'drive'>> & { drive?: () => DriveSpace | null; files?: Record<string, Buffer>; pkgBody?: Buffer } = {}) {
  const { drive, files, pkgBody: body, ...rest } = o;
  const data = tmp();
  const lib = new ModelLibrary({ dataDir: data, drive: async () => DRIVE, allowLoopbackHttp: true, ...(o.pause ? { pause: o.pause } : {}) });
  libraries.push(lib);
  const done: Array<{ folder?: string; model?: string }> = [];
  const bin = files?.[BIN_NAME] ?? BIN, cudart = files?.[CUDART_NAME] ?? CUDART, pkgBody = body ?? PACKAGE;
  const d = new SetupDownloader({
    library: () => lib, releases: { apiBase: base, downloadBase: base }, githubHosts: ['127.0.0.1'], hubBase: base, hubHosts: ['127.0.0.1'],
    release: { ...AUDIOCPP_RELEASE, files: [{ name: BIN_NAME, bytes: bin.length, sha256: sha(bin) }, { name: CUDART_NAME, bytes: cudart.length, sha256: sha(cudart) }] },
    pkg: { ...AUDIOCPP_PACKAGE, bytes: pkgBody.length, sha256: sha(pkgBody) }, hearing: HEARING,
    drive: async () => (drive ? drive() : DRIVE), done: (f) => done.push(f), ...rest,
  });
  downloaders.push(d);
  return { d, lib, done, folder: path.join(tmp(), 'Lattice Aspect', 'Voice') };
}
const BOTH: VoiceSetupDownload[] = [
  { id: 'program', name: 'audio.cpp v0.9.6 for NVIDIA cards', bytes: BIN.length + CUDART.length, from: 'github.com/0xShug0/audio.cpp', to: '' },
  { id: 'package', name: 'Drama 3 for audio.cpp', bytes: PACKAGE.length, from: 'huggingface.co/Jmica/Drama-3-GGUF', to: '' },
];

describe('the voice setup\'s downloads', () => {
  it('reads the measured release by its tag, downloads both files and the package with their SHA-256, unpacks with tar, puts each in place and names them', async () => {
    const s = await sites();
    const { d, done, folder } = downloader(s.base);
    const v = d.start(BOTH, folder);
    expect(v).toMatchObject({ state: 'running', steps: [{ id: 'program', state: 'running' }, { id: 'package', state: 'waiting' }] });
    await d.settled();
    const end = d.view()!;
    expect(end).toMatchObject({ state: 'done', steps: [{ id: 'program', state: 'done' }, { id: 'package', state: 'done' }] });
    const program = path.join(folder, 'audio.cpp', 'v0.9.6-cuda13.3'), model = path.join(folder, 'models', 'Drama-3-GGUF', AUDIOCPP_PACKAGE.file);
    expect(done).toEqual([{ folder: program, model }]);
    // both zips into one folder, the program at its top, the CUDA runtime beside it
    for (const f of ['audiocpp_server.exe', 'ggml-cuda.dll', 'cudart64_13.dll', 'model_specs\\fish_drama3.json']) expect(fs.existsSync(path.join(program, f))).toBe(true);
    expect(fs.readFileSync(model).equals(PACKAGE)).toBe(true);
    // the zips and the unpack folder are gone
    expect(fs.readdirSync(path.join(folder, 'audio.cpp'))).toEqual(['v0.9.6-cuda13.3']);
    expect(end.detail).toMatch(/^In place: audio\.cpp in .*, and Drama 3 in .*, each checked against its SHA-256\. The voice settings now name them\. Nothing was run\.$/);
    // only the measured tag's files were fetched, with no sign-in of any kind
    expect(s.storage().map((x) => x.path).sort()).toEqual([`/storage/${BIN_NAME}`, `/storage/${CUDART_NAME}`, '/storage/package'].sort());
    for (const x of s.seen) expect([x.auth, x.cookie]).toEqual([undefined, undefined]);
    // a second press finds both in place and downloads nothing
    const again = downloader(s.base);
    const before = s.storage().length;
    again.d.start(BOTH, folder);
    await again.d.settled();
    expect(again.d.view()).toMatchObject({ state: 'done' });
    expect(s.storage().length).toBe(before);
  });

  it('the hearing models: Silero VAD checked and put in its folder, Parakeet\'s .tar.bz2 checked, unpacked with tar and its folder put in place; both named', async () => {
    const s = await sites();
    const { d, done, folder } = downloader(s.base);
    const HEAR: VoiceSetupDownload[] = [{ id: 'vad', name: 'Silero VAD', bytes: VAD.length, from: '', to: '' }, { id: 'asr', name: 'Parakeet TDT 0.6B v2 (int8)', bytes: ASR.length, from: '', to: '' }];
    d.start(HEAR, folder);
    await d.settled();
    expect(d.view()).toMatchObject({ state: 'done', steps: [{ id: 'vad', state: 'done' }, { id: 'asr', state: 'done' }] });
    const vadDir = path.join(folder, 'hearing', 'silero'), asrDir = path.join(folder, 'hearing', ASR_TOP);
    expect(done).toEqual([{ vadFolder: vadDir, asrFolder: asrDir }]);
    expect(fs.readFileSync(path.join(vadDir, 'silero_vad.onnx')).equals(VAD)).toBe(true);
    for (const f of ['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt']) expect(fs.existsSync(path.join(asrDir, f))).toBe(true);
    // the archive, its downloads folder and the unpack folder are gone
    expect(fs.readdirSync(path.join(folder, 'hearing')).sort()).toEqual([ASR_TOP, 'silero'].sort());
    expect(s.storage().map((x) => x.path).sort()).toEqual(['/storage/hearing-asr', '/storage/hearing-vad']);
    // already on the PC: a second press downloads nothing
    const before = s.storage().length, again = downloader(s.base);
    again.d.start(HEAR, folder);
    await again.d.settled();
    expect([again.d.view()!.state, s.storage().length]).toEqual(['done', before]);
  });

  /** The hearing models with other figures than the ones the publisher lists: what an installed version holds once they are updated. */
  const SHIPPED = { ...HEARING, vad: { ...HEARING.vad, bytes: 1, sha256: '0'.repeat(64) }, asr: { ...HEARING.asr, bytes: 482_440_461, sha256: '6fc4426b54aa549a0019b8a75b8dea59164e71790a37ac56a045ad57f915f714' } };
  const EARS: VoiceSetupDownload[] = [{ id: 'vad', name: 'Silero VAD', bytes: 1, from: '', to: '' }, { id: 'asr', name: 'Parakeet TDT 0.6B v2 (int8)', bytes: 1, from: '', to: '' }];

  it('takes a file its publisher updated since this version shipped (2026-12-25): the size and SHA-256 GitHub lists now are the ones checked', async () => {
    const s = await sites();
    const { d, done, folder } = downloader(s.base, { hearing: SHIPPED });
    // what the press before the update left: a part of the old archive, which can be neither resumed nor used
    const downloads = path.join(folder, 'hearing', '.downloads'), part = path.join(downloads, `${HEARING_RELEASE.asr.file}.part`);
    fs.mkdirSync(downloads, { recursive: true });
    fs.writeFileSync(part, 'half of the old archive');
    fs.writeFileSync(`${part}.json`, JSON.stringify({ version: 1, url: `${s.base}/${HEARING_RELEASE.repo}/releases/download/${HEARING_RELEASE.tag}/${HEARING_RELEASE.asr.file}`, totalBytes: 482_440_461, sha256: SHIPPED.asr.sha256, sha256Source: 'you', startedAt: '2026-12-24T00:00:00Z' }));
    d.start(EARS, folder);
    await d.settled();
    expect(d.view()).toMatchObject({ state: 'done', steps: [{ id: 'vad', state: 'done' }, { id: 'asr', state: 'done' }] });
    expect(done).toEqual([{ vadFolder: path.join(folder, 'hearing', 'silero'), asrFolder: path.join(folder, 'hearing', ASR_TOP) }]);
    expect(s.storage().every((x) => !x.range)).toBe(true);
    // the program's files the same way, at the release its tag names
    const other = AUDIOCPP_RELEASE.files.map((f) => ({ ...f }));
    const p = downloader(s.base, { release: { ...AUDIOCPP_RELEASE, files: other } });
    p.d.start(BOTH.slice(0, 1), p.folder);
    await p.d.settled();
    expect(p.d.view()).toMatchObject({ state: 'done' });
  });

  it('checks what arrives against what GitHub lists: a file that is not it is deleted and nothing is put in place', async () => {
    const listed = await sites(), sent = await sites({ vad: { body: Buffer.alloc(40_000, 9) } });
    const { d, done, folder } = downloader(sent.base, { releases: { downloadBase: sent.base, fetch: async (u, i) => { const r = await fetch(u.replace('https://api.github.com', listed.base), i); return new Response((await r.text()).replaceAll(listed.base, sent.base), { status: r.status }); } } });
    d.start(EARS.slice(0, 1), folder);
    await d.settled();
    expect(d.view()).toMatchObject({ state: 'failed', detail: expect.stringMatching(/isn’t the file that was published/i) });
    expect(d.view()!.detail).not.toMatch(/may have been updated/);
    expect(done).toEqual([]);
    expect(fs.readdirSync(path.join(folder, 'hearing', 'silero'))).toEqual([]);
  });

  it('when GitHub\'s API gives no answer, the shipped figures are used; a file updated since then says so', async () => {
    const s = await sites({ limited: true });
    const same = downloader(s.base);
    same.d.start(EARS, same.folder);
    await same.d.settled();
    expect(same.d.view()).toMatchObject({ state: 'done' });
    const older = downloader(s.base, { hearing: SHIPPED });
    older.d.start(EARS.slice(0, 1), older.folder);
    await older.d.settled();
    expect(older.d.view()).toMatchObject({ state: 'failed', detail: expect.stringMatching(/It may have been updated by its publisher, and GitHub could not be asked: GitHub's limit on requests/) });
    expect(older.done).toEqual([]);
  });

  it('a release its publisher took down is said, before anything is downloaded', async () => {
    const s = await sites({ gone: true });
    const { d, done, folder } = downloader(s.base);
    d.start(BOTH.slice(0, 1), folder);
    await d.settled();
    expect(d.view()).toMatchObject({ state: 'failed', detail: expect.stringMatching(/GitHub has no release v0\.9\.6 of 0xShug0\/audio\.cpp\./) });
    expect(s.storage()).toEqual([]);
    expect(done).toEqual([]);
  });

  it('a zip that climbs out of its folder is refused whole and deleted; nothing is put in place', async () => {
    const bad = zip([['audiocpp_server.exe', 'MZ'], ['../evil.dll', 'x']]);
    const s = await sites({ files: { [BIN_NAME]: { body: bad }, [CUDART_NAME]: { body: CUDART } } });
    const { d, folder } = downloader(s.base, { files: { [BIN_NAME]: bad } });
    d.start(BOTH.slice(0, 1), folder);
    await d.settled();
    expect(d.view()).toMatchObject({ state: 'failed', detail: expect.stringMatching(/climbs out with "\.\."/) });
    expect(fs.existsSync(path.join(folder, 'audio.cpp', 'v0.9.6-cuda13.3'))).toBe(false);
    expect(fs.existsSync(path.join(folder, 'audio.cpp', '.downloads', BIN_NAME))).toBe(false);
  });

  it('checks the room before the package; a cancel keeps the part and the next press goes on from it', async () => {
    const tight = await sites();
    const small = downloader(tight.base, { drive: () => ({ totalBytes: 1e12, freeBytes: 1000 } as DriveSpace) });
    small.d.start(BOTH.slice(1), small.folder);
    await small.d.settled();
    expect(small.d.view()).toMatchObject({ state: 'failed', detail: expect.stringMatching(/Not enough room: Drama 3 needs/) });
    expect(tight.storage()).toEqual([]);

    const blob: Blob = { body: PACKAGE, slowMs: 20 };
    const s = await sites({ pkg: blob });
    const { d, folder, done } = downloader(s.base);
    d.start(BOTH.slice(1), folder);
    for (let i = 0; i < 100 && !(d.view()?.steps[0]?.progress?.doneBytes); i++) await new Promise((r) => setTimeout(r, 30));
    expect(d.view()!.steps[0]!.progress).toMatchObject({ totalBytes: PACKAGE.length });
    const cancelled = await d.cancel();
    expect(cancelled).toMatchObject({ state: 'cancelled', detail: expect.stringMatching(/^Cancelled at "Drama 3 for audio\.cpp"\. What was downloaded is kept: Click Set up voice again to go on from there\.$/) });
    const part = path.join(folder, 'models', 'Drama-3-GGUF', `${AUDIOCPP_PACKAGE.file}.part`);
    expect(fs.existsSync(part)).toBe(true);
    const kept = fs.statSync(part).size;
    expect(kept).toBeGreaterThan(0);
    // the next press, from the same address, resumes with a range from where it stopped
    blob.slowMs = undefined;
    const before = s.storage().length;
    const next = downloader(s.base);
    next.d.start(BOTH.slice(1), folder);
    await next.d.settled();
    expect([next.d.view()!.state, next.d.view()!.detail]).toEqual(['done', expect.stringMatching(/^In place: Drama 3 in /)]);
    expect(s.storage()[before]!.range).toBe(`bytes=${kept}-`);
    expect(fs.readFileSync(path.join(folder, 'models', 'Drama-3-GGUF', AUDIOCPP_PACKAGE.file)).equals(PACKAGE)).toBe(true);
    expect([done, next.done]).toEqual([[], [{ model: path.join(folder, 'models', 'Drama-3-GGUF', AUDIOCPP_PACKAGE.file) }]]);
  });

  it('through the card\'s routes: offered with their sizes, run only when the press names them, followed, then named in the settings', async () => {
    const s = await sites({ pkg: { body: PACKAGE, slowMs: 5 } });
    const lib = new ModelLibrary({ dataDir: tmp(), drive: async () => DRIVE, allowLoopbackHttp: true });
    libraries.push(lib);
    const home = tmp();
    const gpu = { id: 'n', name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia', vendorId: null, deviceId: null, driver: null, integrated: { value: false, source: 'cim' }, dedicatedTotalBytes: { value: 15.99 * 1024 ** 3, source: 'cim' }, dedicatedUsedBytes: { value: null, source: 'none' }, dedicatedFreeBytes: { value: null, source: 'none' } };
    const t = testApp({
      modulesOn: ['voice', 'voice-talk', 'local-models'] as ModuleId[],
      voice: { engine: () => { throw new Error('no call here'); }, talk: { inspect: async () => ({ state: 'gone' }) }, setup: {
        home, hardware: async () => ({ gpus: [gpu] }) as unknown as HardwareProfile, scanRoots: [], drive: async () => ({ drive: 'C:', freeBytes: 400 * 1024 ** 3 }), ownSpeechServer: async () => false,
        brains: { list: () => [], get: () => undefined, locate: () => ({ missing: [] }), locateAsync: async () => ({ missing: [] }) } as never,
        download: { library: () => lib, releases: { apiBase: s.base, downloadBase: s.base }, githubHosts: ['127.0.0.1'], hubBase: s.base, hubHosts: ['127.0.0.1'], drive: async () => DRIVE, hearing: HEARING, starterVoices: STARTER,
          release: { ...AUDIOCPP_RELEASE, files: [{ name: BIN_NAME, bytes: BIN.length, sha256: sha(BIN) }, { name: CUDART_NAME, bytes: CUDART.length, sha256: sha(CUDART) }] }, pkg: { ...AUDIOCPP_PACKAGE, bytes: PACKAGE.length, sha256: sha(PACKAGE) } },
      } },
    });
    t.config.local = { ...(t.config.local ?? { strataUrl: '', keyEnv: 'STRATA_API_KEY' }), endpoints: [] };
    const voice = t.ctx.voice!;
    downloaders.push(voice.setup.downloader);
    const key = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': t.ctx.orchestration.approvalToken };
    const r = (await call(t.app, 'GET', '/api/voice/setup?engine=audiocpp')).json as VoiceSetupReport;
    expect(r.plan.engine.id).toBe('audiocpp');
    // nothing is on this PC: the hearing models first, then the program, the package, and the starter voice (V7)
    expect(r.plan.downloads.map((d) => [d.id, d.bytes])).toEqual([['vad', VAD.length], ['asr', ASR.length], ['program', BIN.length + CUDART.length], ['package', PACKAGE.length], ['voice', STARTER_VOICES[0]!.bytes]]);
    // the press must name what the card showed
    expect((await call(t.app, 'POST', '/api/voice/setup', { engine: 'audiocpp' }, key)).json.error).toBe('What would be downloaded changed since the card was shown. Look at it again.');
    expect(s.storage()).toEqual([]);
    expect((await call(t.app, 'POST', '/api/voice/setup', { engine: 'audiocpp', downloads: ['program', 'package'] }, key)).status).toBe(409);
    const pressed = await call(t.app, 'POST', '/api/voice/setup', { engine: 'audiocpp', downloads: ['vad', 'asr', 'program', 'package', 'voice'] }, key);
    expect(pressed.status).toBe(200);
    expect((pressed.json as VoiceSetupReport).run).toMatchObject({ state: 'running' });
    // the settings the press names are written at once; the files' paths, and calls moving to Voice talk, once they are in place
    expect(voice.settings.get().talk.speech.engine).toBe('audiocpp');
    expect(voice.settings.get().path).toBe('live');
    await voice.setup.downloader.settled();
    expect(voice.settings.get().path).toBe('talk');
    const after = (await call(t.app, 'GET', '/api/voice/setup')).json as VoiceSetupReport;
    expect(after.run).toMatchObject({ state: 'done' });
    const folder = path.join(home, 'Lattice Aspect', 'Voice');
    const voiceWav = path.join(folder, 'voices', STARTER_VOICES[0]!.localFile);
    expect(voice.settings.get().talk.speech.audiocpp).toMatchObject({ folder: path.join(folder, 'audio.cpp', 'v0.9.6-cuda13.3'), model: path.join(folder, 'models', 'Drama-3-GGUF', AUDIOCPP_PACKAGE.file), voiceRef: voiceWav, expertCache: 48, contextLength: 2048 });
    expect(fs.readFileSync(voiceWav.replace(/\.wav$/i, '.txt'), 'utf8').trim()).toBe(STARTER_VOICES[0]!.transcript);
    expect(voice.settings.get().talk.ears).toMatchObject({ vadFolder: path.join(folder, 'hearing', 'silero'), asrFolder: path.join(folder, 'hearing', ASR_TOP) });
    expect(after.plan.steps.find((x) => x.id === 'ears')).toMatchObject({ state: 'ready' });
    expect(after.plan.steps.find((x) => x.id === 'program')).toMatchObject({ state: 'ready' });
    expect(after.plan.steps.find((x) => x.id === 'model')).toMatchObject({ state: 'ready' });
    expect(after.plan.steps.find((x) => x.id === 'speaker')).toMatchObject({ state: 'ready' });
    expect(after.plan.state).toBe('ready');
    // nothing to cancel now
    expect((await call(t.app, 'POST', '/api/voice/setup/cancel', {}, key)).status).toBe(409);
    await voice.stop();
  });

  it('a press whose downloads fail leaves calls on GPT-Live (2026-12-25)', async () => {
    const s = await sites();
    const lib = new ModelLibrary({ dataDir: tmp(), drive: async () => DRIVE, allowLoopbackHttp: true });
    libraries.push(lib);
    const t = testApp({
      modulesOn: ['voice', 'voice-talk', 'local-models'] as ModuleId[],
      voice: { engine: () => { throw new Error('no call here'); }, talk: { inspect: async () => ({ state: 'gone' }) }, setup: {
        home: tmp(), hardware: async () => ({ gpus: [] }) as unknown as HardwareProfile, scanRoots: [], drive: async () => ({ drive: 'C:', freeBytes: 400 * 1024 ** 3 }), ownSpeechServer: async () => false,
        brains: { list: () => [], get: () => undefined, locate: () => ({ missing: [] }), locateAsync: async () => ({ missing: [] }) } as never,
        // Kokoro's release is not among the stand-in's: its download fails after the hearing models are in place
        download: { library: () => lib, releases: { apiBase: s.base, downloadBase: s.base }, githubHosts: ['127.0.0.1'], hubBase: s.base, hubHosts: ['127.0.0.1'], drive: async () => DRIVE, hearing: HEARING, starterVoices: STARTER },
      } },
    });
    const voice = t.ctx.voice!;
    downloaders.push(voice.setup.downloader);
    voice.settings.update({ enabled: true });
    const key = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': t.ctx.orchestration.approvalToken };
    const r = (await call(t.app, 'GET', '/api/voice/setup')).json as VoiceSetupReport;
    expect(r.plan.steps.find((x) => x.id === 'path')).toMatchObject({ state: 'set', says: expect.stringMatching(/once the downloads are in place/) });
    const pressed = await call(t.app, 'POST', '/api/voice/setup', { downloads: r.plan.downloads.map((d) => d.id) }, key);
    expect(pressed.status).toBe(200);
    await voice.setup.downloader.settled();
    expect(voice.setup.downloader.view()).toMatchObject({ state: 'failed' });
    expect(voice.settings.get()).toMatchObject({ enabled: true, path: 'live' });
    await voice.stop();
  });

  it('one click at a time; refused while paused, and a pause stops one under way', async () => {
    const s = await sites({ pkg: { body: PACKAGE, slowMs: 20 } });
    const gate: { held?: string } = {};
    const pause = { holding: () => gate.held } as SetupDownloadOptions['pause'];
    const { d, folder } = downloader(s.base, { pause });
    d.start(BOTH.slice(1), folder);
    expect(() => d.start(BOTH.slice(1), folder)).toThrow(/already downloading/);
    // paused while the bytes flow
    for (let i = 0; i < 100 && !(d.view()?.steps[0]?.progress?.doneBytes); i++) await new Promise((r) => setTimeout(r, 30));
    gate.held = 'Lattice Aspect is paused.';
    await d.settled();
    expect(d.view()).toMatchObject({ state: 'stopped', detail: expect.stringMatching(/^Stopped because Lattice Aspect is paused/) });
    expect(() => d.start(BOTH.slice(1), folder)).toThrow(/Lattice Aspect is paused\. Nothing was downloaded\./);
  });

  it('Part A #2 (2026-11-27): R9700 speech.cpp one-press download fetches speech.exe Vulkan zip + Drama 3 GGUF with SHA-256 and writes speechcpp settings', async () => {
    const spZipName = SPEECHCPP_RELEASE.files[0].name;
    const spZip = zip([['speech.exe', 'MZ stand-in speech.exe'], ['vulkan-helper.dll', 'MZ']]);
    const spModel = Buffer.alloc(160_000, 9);
    const server = http.createServer((req, res) => {
      const url = decodeURIComponent((req.url ?? '/').split('?')[0]!);
      if (url === `/repos/${SPEECHCPP_RELEASE.repo}/releases/tags/${SPEECHCPP_RELEASE.tag}`) {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          tag_name: SPEECHCPP_RELEASE.tag, published_at: '2026-11-15T06:15:31Z', draft: false, prerelease: false,
          assets: [{ name: spZipName, size: spZip.length, digest: `sha256:${sha(spZip)}`, browser_download_url: `${base}/${SPEECHCPP_RELEASE.repo}/releases/download/${SPEECHCPP_RELEASE.tag}/${spZipName}` }],
        }));
        return;
      }
      if (url === `/${SPEECHCPP_RELEASE.repo}/releases/download/${SPEECHCPP_RELEASE.tag}/${spZipName}`) { res.writeHead(200, { 'content-length': spZip.length }).end(spZip); return; }
      if (url === `/${SPEECHCPP_PACKAGE.repo}/resolve/${SPEECHCPP_PACKAGE.revision}/${SPEECHCPP_PACKAGE.file}`) { res.writeHead(200, { 'content-length': spModel.length }).end(spModel); return; }
      const hear = `/${HEARING_RELEASE.repo}/releases/download/${HEARING_RELEASE.tag}/`;
      if (url.startsWith(`/repos/${HEARING_RELEASE.repo}/`)) { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ tag_name: HEARING_RELEASE.tag, published_at: '2023-11-21T09:42:36Z', draft: false, prerelease: false, assets: [[HEARING_RELEASE.vad.file, VAD], [HEARING_RELEASE.asr.file, ASR]].map(([name, b]) => ({ name, size: (b as Buffer).length, digest: `sha256:${sha(b as Buffer)}`, browser_download_url: `${base}${hear}${name as string}` })) })); return; }
      if (url === `${hear}${HEARING_RELEASE.vad.file}`) { res.writeHead(200, { 'content-length': VAD.length }).end(VAD); return; }
      if (url === `${hear}${HEARING_RELEASE.asr.file}`) { res.writeHead(200, { 'content-length': ASR.length }).end(ASR); return; }
      for (const v of STARTER_VOICES) {
        if (url === `/${v.repo}/resolve/${v.revision}/${v.remotePath}`) { res.writeHead(200, { 'content-length': VOICE_WAV.length }).end(VOICE_WAV); return; }
      }
      res.writeHead(404).end();
    });
    servers.push(server);
    const port = await new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)));
    const base = `http://127.0.0.1:${port}`;
    const lib = new ModelLibrary({ dataDir: tmp(), drive: async () => DRIVE, allowLoopbackHttp: true });
    libraries.push(lib);
    const home = tmp();
    const r9700 = { id: 'amd', name: 'AMD Radeon AI PRO R9700', vendor: 'amd', vendorId: null, deviceId: null, driver: null, integrated: { value: false, source: 'cim' }, drivesDisplay: { value: false, source: 'display-config' }, dedicatedTotalBytes: { value: 31.9 * 1024 ** 3, source: 'cim' }, dedicatedUsedBytes: { value: null, source: 'none' }, dedicatedFreeBytes: { value: 31.4 * 1024 ** 3, source: 'gpu-counters' } };
    const rtx = { id: 'nv', name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia', vendorId: null, deviceId: null, driver: null, integrated: { value: false, source: 'cim' }, drivesDisplay: { value: true, source: 'display-config' }, dedicatedTotalBytes: { value: 15.99 * 1024 ** 3, source: 'cim' }, dedicatedUsedBytes: { value: null, source: 'none' }, dedicatedFreeBytes: { value: 13.5 * 1024 ** 3, source: 'gpu-counters' } };
    const t = testApp({
      modulesOn: ['voice', 'voice-talk', 'local-models'] as ModuleId[],
      voice: {
        engine: () => { throw new Error('no call here'); },
        talk: { inspect: async () => ({ state: 'gone' }) },
        setup: {
          home, hardware: async () => ({ gpus: [rtx, r9700] }) as unknown as HardwareProfile, scanRoots: [], drive: async () => ({ drive: 'C:', freeBytes: 400 * 1024 ** 3 }), ownSpeechServer: async () => false,
          brains: { list: () => [], get: () => undefined, locate: () => ({ missing: [] }), locateAsync: async () => ({ missing: [] }) } as never,
          download: {
            library: () => lib, releases: { apiBase: base, downloadBase: base }, githubHosts: ['127.0.0.1'], hubBase: base, hubHosts: ['127.0.0.1'], drive: async () => DRIVE, hearing: HEARING,
            speechRelease: { ...SPEECHCPP_RELEASE, files: [{ name: spZipName, bytes: spZip.length, sha256: sha(spZip) }] },
            speechPkg: { ...SPEECHCPP_PACKAGE, bytes: spModel.length, sha256: sha(spModel) },
            starterVoices: STARTER,
          },
        },
      },
    });
    const voice = t.ctx.voice!;
    downloaders.push(voice.setup.downloader);
    const key = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': t.ctx.orchestration.approvalToken };
    const r = (await call(t.app, 'GET', '/api/voice/setup')).json as VoiceSetupReport;
    expect(r.plan.card?.chosen).toBe('AMD Radeon AI PRO R9700');
    expect(r.plan.engine.id).toBe('speechcpp');
    expect(r.plan.downloads.map((d) => [d.id, d.engine, d.runsOn])).toEqual([
      ['vad', undefined, 'CPU (processor)'],
      ['asr', undefined, 'CPU (processor)'],
      ['program', 'speechcpp', 'AMD Radeon AI PRO R9700'],
      ['package', 'speechcpp', 'AMD Radeon AI PRO R9700 (~22 GB VRAM)'],
      ['voice', undefined, 'Shared voice reference (speech.cpp & audio.cpp)'],
    ]);
    const pressed = await call(t.app, 'POST', '/api/voice/setup', { downloads: ['vad', 'asr', 'program', 'package', 'voice'] }, key);
    expect(pressed.status).toBe(200);
    await voice.setup.downloader.settled();
    const after = (await call(t.app, 'GET', '/api/voice/setup')).json as VoiceSetupReport;
    expect(after.run).toMatchObject({ state: 'done' });
    const folder = path.join(home, 'Lattice Aspect', 'Voice');
    expect(voice.settings.get().talk.speech.speechcpp).toMatchObject({
      device: 'AMD Radeon AI PRO R9700',
      program: path.join(folder, 'speech.cpp', SPEECHCPP_RELEASE.folder, 'speech.exe'),
      model: path.join(folder, 'models', SPEECHCPP_PACKAGE.folder, SPEECHCPP_PACKAGE.file),
      voiceFile: path.join(folder, 'voices', STARTER_VOICES[0]!.localFile),
    });
    expect(after.plan.state).toBe('ready');
    await voice.stop();
  });

  it('A1: switching from working speech.cpp to audio.cpp defers engine change while downloads are pending, cancelled, or failed, and switches atomically only on completion', async () => {
    const pkgBlob: Blob = { body: PACKAGE, slowMs: 15 };
    const s = await sites({ pkg: pkgBlob });
    const lib = new ModelLibrary({ dataDir: tmp(), drive: async () => DRIVE, allowLoopbackHttp: true });
    libraries.push(lib);
    const home = tmp();
    const existing = tmp();
    // Working speech.cpp on R9700 + hearing models + voice already on disk
    const vadDir = path.join(existing, 'hearing', 'silero');
    const asrDir = path.join(existing, 'hearing', 'parakeet');
    const spProg = path.join(existing, 'speech.cpp', 'speech.exe');
    const spModel = path.join(existing, 'models', 'Drama-35B-A3B-v3-Q4_K.gguf');
    const voiceWav = path.join(existing, 'voices', 'heart-clear-ref.wav');
    fs.mkdirSync(vadDir, { recursive: true }); fs.writeFileSync(path.join(vadDir, 'silero_vad.onnx'), 'v');
    fs.mkdirSync(asrDir, { recursive: true });
    for (const f of ['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt']) fs.writeFileSync(path.join(asrDir, f), 'a');
    fs.mkdirSync(path.dirname(spProg), { recursive: true }); fs.writeFileSync(spProg, 'MZ');
    fs.mkdirSync(path.dirname(spModel), { recursive: true }); fs.writeFileSync(spModel, 'gguf');
    fs.mkdirSync(path.dirname(voiceWav), { recursive: true }); fs.writeFileSync(voiceWav, VOICE_WAV);
    fs.writeFileSync(voiceWav.replace(/\.wav$/i, '.txt'), 'Hello.');

    const r9700 = { id: 'amd', name: 'AMD Radeon AI PRO R9700', vendor: 'amd', vendorId: null, deviceId: null, driver: null, integrated: { value: false, source: 'cim' }, drivesDisplay: { value: false, source: 'display-config' }, dedicatedTotalBytes: { value: 31.9 * 1024 ** 3, source: 'cim' }, dedicatedUsedBytes: { value: null, source: 'none' }, dedicatedFreeBytes: { value: 31.4 * 1024 ** 3, source: 'gpu-counters' } };
    const rtx = { id: 'nv', name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia', vendorId: null, deviceId: null, driver: null, integrated: { value: false, source: 'cim' }, drivesDisplay: { value: true, source: 'display-config' }, dedicatedTotalBytes: { value: 15.99 * 1024 ** 3, source: 'cim' }, dedicatedUsedBytes: { value: null, source: 'none' }, dedicatedFreeBytes: { value: 13.5 * 1024 ** 3, source: 'gpu-counters' } };
    const mkApp = (badPkg = false) => testApp({
      modulesOn: ['voice', 'voice-talk', 'local-models'] as ModuleId[],
      voice: {
        engine: () => { throw new Error('no call here'); },
        talk: { inspect: async () => ({ state: 'gone' }) },
        setup: {
          home, hardware: async () => ({ gpus: [r9700, rtx] }) as unknown as HardwareProfile, scanRoots: [], drive: async () => ({ drive: 'C:', freeBytes: 400 * 1024 ** 3 }), ownSpeechServer: async () => false,
          brains: { list: () => [], get: () => undefined, locate: () => ({ missing: [] }), locateAsync: async () => ({ missing: [] }) } as never,
          download: {
            library: () => lib, releases: { apiBase: s.base, downloadBase: s.base }, githubHosts: ['127.0.0.1'], hubBase: s.base, hubHosts: ['127.0.0.1'], drive: async () => DRIVE, hearing: HEARING, starterVoices: STARTER,
            release: { ...AUDIOCPP_RELEASE, files: [{ name: BIN_NAME, bytes: BIN.length, sha256: sha(BIN) }, { name: CUDART_NAME, bytes: CUDART.length, sha256: sha(CUDART) }] },
            pkg: { ...AUDIOCPP_PACKAGE, bytes: PACKAGE.length, sha256: badPkg ? '0'.repeat(64) : sha(PACKAGE) },
          },
        },
      },
    });

    const seedWorkingSpeechCpp = (voice: NonNullable<ReturnType<typeof mkApp>['ctx']['voice']>) => {
      voice.settings.update({ enabled: true });
      voice.settings.updateTalk({
        path: 'talk',
        ears: { vadFolder: vadDir, asrFolder: asrDir },
        speech: { engine: 'speechcpp', speechcpp: { program: spProg, model: spModel, voiceFile: voiceWav, device: r9700.name } },
      });
    };

    // 1. Pending + Cancelled: engine stays speechcpp throughout and after cancel
    const t1 = mkApp();
    const voice1 = t1.ctx.voice!;
    downloaders.push(voice1.setup.downloader);
    seedWorkingSpeechCpp(voice1);
    const key1 = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': t1.ctx.orchestration.approvalToken };
    const press1 = await call(t1.app, 'POST', '/api/voice/setup', { card: rtx.name, engine: 'audiocpp', downloads: ['program', 'package'] }, key1);
    expect(press1.status).toBe(200);
    const run1 = (press1.json as VoiceSetupReport).run!;
    expect(run1.state).toBe('running');
    expect(run1.deferNotice).toBe('Calls keep using speech.cpp while these files download. Switching to audio.cpp happens only once every file finishes and passes its SHA-256 check; cancelling leaves speech.cpp untouched.');
    // Pending: working engine MUST remain speechcpp!
    expect(voice1.settings.get().talk.speech.engine).toBe('speechcpp');
    // Wait briefly until package starts downloading, then cancel
    for (let i = 0; i < 100 && voice1.setup.downloader.view()?.steps[1]?.state !== 'running'; i++) await new Promise((r) => setTimeout(r, 20));
    const cancelled = await call(t1.app, 'POST', '/api/voice/setup/cancel', {}, key1);
    expect(cancelled.status).toBe(200);
    expect((cancelled.json as VoiceSetupReport).run?.detail).toContain('Calls still use speech.cpp.');
    expect(voice1.settings.get().talk.speech.engine).toBe('speechcpp');
    await voice1.stop();

    // 2. Failed (SHA-256 mismatch): engine stays speechcpp
    pkgBlob.slowMs = undefined;
    const t2 = mkApp(true);
    const voice2 = t2.ctx.voice!;
    downloaders.push(voice2.setup.downloader);
    seedWorkingSpeechCpp(voice2);
    const key2 = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': t2.ctx.orchestration.approvalToken };
    const offer2 = (await call(t2.app, 'GET', `/api/voice/setup?card=${encodeURIComponent(rtx.name)}&engine=audiocpp`)).json as VoiceSetupReport;
    const dlIds2 = offer2.plan.downloads.map((d) => d.id);
    expect(dlIds2).toContain('package');
    const press2 = await call(t2.app, 'POST', '/api/voice/setup', { card: rtx.name, engine: 'audiocpp', downloads: dlIds2 }, key2);
    expect(press2.status).toBe(200);
    await voice2.setup.downloader.settled();
    expect(voice2.setup.downloader.view()?.state).toBe('failed');
    expect(voice2.setup.downloader.view()?.detail).toContain('Calls still use speech.cpp.');
    expect(voice2.settings.get().talk.speech.engine).toBe('speechcpp');
    await voice2.stop();

    // 3. Completed: switches atomically to audiocpp with all paths once every download passes SHA-256
    const t3 = mkApp(false);
    const voice3 = t3.ctx.voice!;
    downloaders.push(voice3.setup.downloader);
    seedWorkingSpeechCpp(voice3);
    const key3 = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': t3.ctx.orchestration.approvalToken };
    const offer3 = (await call(t3.app, 'GET', `/api/voice/setup?card=${encodeURIComponent(rtx.name)}&engine=audiocpp`)).json as VoiceSetupReport;
    const dlIds3 = offer3.plan.downloads.map((d) => d.id);
    const press3 = await call(t3.app, 'POST', '/api/voice/setup', { card: rtx.name, engine: 'audiocpp', downloads: dlIds3 }, key3);
    expect(press3.status).toBe(200);
    await voice3.setup.downloader.settled();
    expect(voice3.setup.downloader.view()?.state).toBe('done');
    expect(voice3.settings.get().talk.speech.engine).toBe('audiocpp');
    expect(voice3.settings.get().talk.speech.audiocpp.model).toBe(path.join(home, 'Lattice Aspect', 'Voice', 'models', 'Drama-3-GGUF', AUDIOCPP_PACKAGE.file));
    expect(voice3.settings.get().talk.speech.audiocpp.voiceRef).toBe(voiceWav);
    // Original speech.cpp paths stay intact for switching back later
    expect(voice3.settings.get().talk.speech.speechcpp.program).toBe(spProg);
    await voice3.stop();

    // 4. B2: Settings edit during a deferred download -> keeps the person's Settings choice & downloaded files, says why
    pkgBlob.slowMs = 15;
    const home4 = tmp();
    const mkAppHome = (h: string, dataDir?: string) => testApp({
      ...(dataDir ? { dataDir } : {}),
      modulesOn: ['voice', 'voice-talk', 'local-models'] as ModuleId[],
      voice: {
        engine: () => { throw new Error('no call here'); },
        talk: { inspect: async () => ({ state: 'gone' }) },
        setup: {
          home: h, hardware: async () => ({ gpus: [r9700, rtx] }) as unknown as HardwareProfile, scanRoots: [], drive: async () => ({ drive: 'C:', freeBytes: 400 * 1024 ** 3 }), ownSpeechServer: async () => false,
          brains: { list: () => [], get: () => undefined, locate: () => ({ missing: [] }), locateAsync: async () => ({ missing: [] }) } as never,
          download: {
            library: () => lib, releases: { apiBase: s.base, downloadBase: s.base }, githubHosts: ['127.0.0.1'], hubBase: s.base, hubHosts: ['127.0.0.1'], drive: async () => DRIVE, hearing: HEARING, starterVoices: STARTER,
            release: { ...AUDIOCPP_RELEASE, files: [{ name: BIN_NAME, bytes: BIN.length, sha256: sha(BIN) }, { name: CUDART_NAME, bytes: CUDART.length, sha256: sha(CUDART) }] },
            pkg: { ...AUDIOCPP_PACKAGE, bytes: PACKAGE.length, sha256: sha(PACKAGE) },
          },
        },
      },
    });
    const t4 = mkAppHome(home4);
    const voice4 = t4.ctx.voice!;
    downloaders.push(voice4.setup.downloader);
    seedWorkingSpeechCpp(voice4);
    const key4 = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': t4.ctx.orchestration.approvalToken };
    const press4 = await call(t4.app, 'POST', '/api/voice/setup', { card: rtx.name, engine: 'audiocpp', downloads: ['program', 'package'] }, key4);
    expect(press4.status).toBe(200);
    // Person edits Voice settings while downloading
    voice4.settings.updateTalk({ speech: { engine: 'openai-compatible', openaiCompatible: { url: 'http://127.0.0.1:8880' } } });
    pkgBlob.slowMs = undefined;
    await voice4.setup.downloader.settled();
    expect(voice4.setup.downloader.view()?.state).toBe('done');
    expect(voice4.setup.downloader.view()?.detail).toContain('The speech engine was not switched because Voice settings changed while the files were downloading; the downloaded files were kept.');
    expect(voice4.settings.get().talk.speech.engine).toBe('openai-compatible');
    expect(fs.existsSync(path.join(home4, 'Lattice Aspect', 'Voice', 'models', 'Drama-3-GGUF', AUDIOCPP_PACKAGE.file))).toBe(true);
    await voice4.stop();

    // 5. Restart mid-download + second run id: shutting down mid-download keeps speechcpp working; restarting on same
    // dataDir + home resumes with a new run id and switches atomically only once complete
    const home5 = tmp(), data5 = tmp();
    pkgBlob.slowMs = 20;
    const t5a = mkAppHome(home5, data5);
    const voice5a = t5a.ctx.voice!;
    downloaders.push(voice5a.setup.downloader);
    seedWorkingSpeechCpp(voice5a);
    const key5a = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': t5a.ctx.orchestration.approvalToken };
    const press5a = await call(t5a.app, 'POST', '/api/voice/setup', { card: rtx.name, engine: 'audiocpp', downloads: ['program', 'package'] }, key5a);
    expect(press5a.status).toBe(200);
    const runIdA = (press5a.json as VoiceSetupReport).run!.id;
    for (let i = 0; i < 100 && voice5a.setup.downloader.view()?.steps[1]?.state !== 'running'; i++) await new Promise((r) => setTimeout(r, 20));
    await voice5a.stop(); // simulates service restart mid-download
    // New service instance on same dataDir + home: working speech.cpp is untouched!
    pkgBlob.slowMs = undefined;
    const t5b = mkAppHome(home5, data5);
    const voice5b = t5b.ctx.voice!;
    downloaders.push(voice5b.setup.downloader);
    expect(voice5b.settings.get().talk.speech.engine).toBe('speechcpp');
    const key5b = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': t5b.ctx.orchestration.approvalToken };
    const offer5b = (await call(t5b.app, 'GET', `/api/voice/setup?card=${encodeURIComponent(rtx.name)}&engine=audiocpp`)).json as VoiceSetupReport;
    const press5b = await call(t5b.app, 'POST', '/api/voice/setup', { card: rtx.name, engine: 'audiocpp', downloads: offer5b.plan.downloads.map((d) => d.id) }, key5b);
    expect(press5b.status).toBe(200);
    const runIdB = (press5b.json as VoiceSetupReport).run!.id;
    expect(runIdB).not.toBe(runIdA);
    await voice5b.setup.downloader.settled();
    expect(voice5b.setup.downloader.view()?.state).toBe('done');
    expect(voice5b.settings.get().talk.speech.engine).toBe('audiocpp');
    await voice5b.stop();
  }, 45_000);

  it('A6: starterVoice refuses to write transcript .txt through a planted symlink', async () => {
    const s = await sites();
    const { d, folder } = downloader(s.base, { starterVoices: STARTER });
    const voicesDir = path.join(folder, 'voices');
    fs.mkdirSync(voicesDir, { recursive: true });
    const outside = path.join(tmp(), 'outside.txt');
    fs.writeFileSync(outside, 'DO NOT OVERWRITE');
    const txtLink = path.join(voicesDir, STARTER_VOICES[0]!.localFile.replace(/\.wav$/i, '.txt'));
    let madeLink = false;
    try {
      fs.symlinkSync(outside, txtLink);
      madeLink = true;
    } catch {
      // OS denied creating symlink without Developer Mode/elevation
    }
    if (!madeLink) return;
    d.start([{ id: 'voice', voiceId: STARTER_VOICES[0]!.id, name: 'Starter voice', role: 'Voice', runsOn: 'Shared', bytes: VOICE_WAV.length, from: 'huggingface.co', to: path.join(voicesDir, STARTER_VOICES[0]!.localFile) }], folder);
    await d.settled();
    expect(d.view()).toMatchObject({ state: 'failed', detail: expect.stringMatching(/is a link; Lattice Aspect does not write through it/) });
    expect(fs.readFileSync(outside, 'utf8')).toBe('DO NOT OVERWRITE');
  });
});
